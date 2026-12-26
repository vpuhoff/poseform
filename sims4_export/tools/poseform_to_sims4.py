#!/usr/bin/env python3
"""Poseform → Sims 4: поза из Poseform в клип и .package для игры.

Команды:
  trait    JSON Poseform → .package, заменяющий CAS-анимацию черты (по умолчанию «Романтик», м)
  clip     JSON Poseform → .clip и .clipheader по шаблону клипа
  inspect  показать ресурсы .package или каналы .clip
  blend    JSON Poseform → .blend с Action на риге Sims 4 (через Blender)
  package  готовые .clip → .package (через s4tk-build)
  hash     FNV-хеши имени клипа

Примеры:
  python3 poseform_to_sims4.py trait pose.json --out build/Romantic_pose.package
  python3 poseform_to_sims4.py clip pose.json --template my.clip --out build/clips/
  python3 poseform_to_sims4.py inspect build/Romantic_pose.package
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dbpf  # noqa: E402
import s4clip  # noqa: E402

VERSION = "1.0.0"
DATA = os.path.join(HERE, "..", "data")
DEFAULT_RIG = os.path.join(DATA, "rig_rest_adult.json")
TEMPLATES = os.path.join(DATA, "templates")
# Черты, для которых есть шаблон: (черта, пол) → имя клипа EA, который заменяется.
TRAIT_CLIPS = {("romantic", "m"): "a_CAS_trait_romantic_m_cockHeadAndSway_x"}
CLIP_HEADER_TYPE = 0xBC4A5044
BLENDER_SCRIPT = os.path.join(HERE, "..", "blender", "poseform_s4.py")

CLIP_TYPE = 0x6B20C4F3  # sims4.resources.Types.CLIP
CLIP_GROUP = 0x00000000  # игра ищет клип по имени: Key.hash64(name, type=CLIP), group=0

FNV32_OFFSET, FNV32_PRIME = 0x811C9DC5, 0x01000193
FNV64_OFFSET, FNV64_PRIME = 0xCBF29CE484222325, 0x00000100000001B3

# Имя клипа: латиница, цифры, подчёркивание (так их пишут EA и S4AT).
NAME_RE = re.compile(r"^[A-Za-z0-9_]+$")


def fnv32(text, high_bit=False):
    """FNV-1 32 от строки в нижнем регистре, как sims4.hash_util.hash32."""
    h = FNV32_OFFSET
    for b in text.lower().encode("utf-8"):
        h = (h * FNV32_PRIME) & 0xFFFFFFFF
        h ^= b
    return h | 0x80000000 if high_bit else h


def fnv64(text, high_bit=False):
    """FNV-1 64 от строки в нижнем регистре, как sims4.hash_util.hash64."""
    h = FNV64_OFFSET
    for b in text.lower().encode("utf-8"):
        h = (h * FNV64_PRIME) & 0xFFFFFFFFFFFFFFFF
        h ^= b
    return h | 0x8000000000000000 if high_bit else h


def fail(msg):
    print("ошибка: " + msg, file=sys.stderr)
    sys.exit(1)


# --------------------------------------------------------------------------- blend

def find_blender(explicit):
    for cand in (explicit, os.environ.get("BLENDER"), shutil.which("blender")):
        if cand and (os.path.isfile(cand) or shutil.which(cand)):
            return cand
    fail("не найден Blender: укажите --blender или переменную BLENDER")


def check_pose_json(path):
    try:
        data = json.load(open(path, encoding="utf-8"))
    except (OSError, ValueError) as exc:
        fail("%s: %s" % (path, exc))
    bones = data.get("bones") if isinstance(data, dict) else None
    if not bones:
        fail("%s: нет bones — сохраните позу через get_state с path или export json" % path)
    names = {b.get("name") for b in bones}
    for need in ("ROOT_bind", "Pelvis", "Head", "L_Hand", "R_Hand"):
        if need not in names:
            fail("%s: нет кости %s — это не риг Sims 4" % (path, need))
    return len(bones)


def cmd_blend(args):
    if args.names and len(args.names) != len(args.poses):
        fail("--name: нужно столько же имён, сколько поз (%d)" % len(args.poses))
    for p in args.poses:
        print("  %s: костей %d" % (p, check_pose_json(p)))
    if not os.path.isfile(args.rig):
        fail("риг не найден: " + args.rig)
    for n in args.names or []:
        if not NAME_RE.match(n):
            fail("имя Action '%s': только латиница, цифры и _" % n)
    blender = find_blender(args.blender)
    out = os.path.abspath(args.out)
    report = os.path.abspath(args.report or os.path.splitext(out)[0] + "_report.json")
    cmd = [blender, "-b", "--factory-startup", "--python", BLENDER_SCRIPT, "--",
           "--rig", os.path.abspath(args.rig), "--save", out, "--report", report, "--frames", args.frames]
    if args.armature:
        cmd += ["--armature", args.armature]
    if args.rotation_only:
        cmd.append("--rotation-only")
    for i, p in enumerate(args.poses):
        cmd += ["--pose", os.path.abspath(p)]
        if args.names:
            cmd += ["--name", args.names[i]]
    print("Blender: " + " ".join(cmd[:2]) + " …")
    proc = subprocess.run(cmd, capture_output=True, text=True)
    for line in (proc.stdout + proc.stderr).splitlines():
        if "[poseform_s4]" in line or "Error" in line:
            print("  " + line.replace("[poseform_s4] ", ""))
    if proc.returncode != 0 or not os.path.isfile(out):
        fail("Blender завершился с кодом %d" % proc.returncode)
    rep = json.load(open(report, encoding="utf-8"))
    worst = max(p["joint_error_cm_max"] for p in rep["poses"])
    print("Готово: %s (%d поз, ошибка суставов до %.2f см), отчёт %s"
          % (out, len(rep["poses"]), worst, report))
    if worst > 1.0:
        print("предупреждение: ошибка больше 1 см — проверьте, что это взрослый риг Sims 4")


# --------------------------------------------------------------------------- package

def cmd_package(args):
    out = os.path.abspath(args.out)
    build_dir = os.path.dirname(out)
    os.makedirs(build_dir, exist_ok=True)
    resources, seen = [], {}
    for path in args.clips:
        if not os.path.isfile(path):
            fail("нет файла " + path)
        name = os.path.splitext(os.path.basename(path))[0]
        if args.prefix and not name.startswith(args.prefix):
            name = args.prefix + name
        if not NAME_RE.match(name):
            fail("имя клипа '%s': только латиница, цифры и _" % name)
        size = os.path.getsize(path)
        if size < 64:
            fail("%s: %d байт — это не clip" % (path, size))
        inst = fnv64(name, high_bit=args.high_bit)
        if inst in seen:
            fail("клипы %s и %s дают одинаковый ключ" % (seen[inst], path))
        seen[inst] = path
        resources.append({"type": "0x%08X" % CLIP_TYPE, "group": "0x%08X" % CLIP_GROUP,
                          "instance": "0x%016X" % inst, "path": os.path.relpath(os.path.abspath(path), build_dir),
                          "_clip_name": name})
        print("  %s → CLIP %08X:%08X:%016X" % (name, CLIP_TYPE, CLIP_GROUP, inst))
    manifest = os.path.splitext(out)[0] + ".manifest.json"
    with open(manifest, "w", encoding="utf-8") as f:
        json.dump({"resources": [{k: v for k, v in r.items() if not k.startswith("_")} for r in resources],
                   "clips": {r["_clip_name"]: r["instance"] for r in resources}}, f, indent=2, ensure_ascii=False)
    tool = shutil.which("s4tk-build")
    if not tool:
        print("s4tk-build не найден; манифест: " + manifest)
        return
    proc = subprocess.run([tool, manifest, out], capture_output=True, text=True, cwd=build_dir)
    if proc.returncode != 0:
        fail("s4tk-build: " + (proc.stderr or proc.stdout).strip())
    print("Готово: %s (%d клипов), манифест %s" % (out, len(resources), manifest))


# --------------------------------------------------------------------------- clip / trait

def make_clip(pose, template_path, rig_path, mirror, clip_name=None):
    """Клип и заголовок из позы. Возвращает (clip, header, имя, сводка)."""
    check_pose_json(pose)
    template = open(template_path, "rb").read()
    rig = s4clip.load_rig(rig_path)
    channels, missing = s4clip.pose_channels(rig, pose, template, mirror=mirror)
    if missing:
        print("предупреждение: в риге нет костей шаблона %s — оставлены как в шаблоне" % ", ".join(missing))
    clip = s4clip.write_clip(template, channels, clip_name)
    header = s4clip.write_clip(clip, [])
    info = s4clip.read_clip(clip)
    # Проверка: раскодированный клип против точных значений до сжатия.
    worst_rot = worst_pos = 0.0
    for (_, kind, exact), ch in zip(channels, info["channels"]):
        if kind == s4clip.ROT:
            a, b = s4clip.q_norm(exact), s4clip.q_norm(ch["values"])
            dot = min(1.0, abs(sum(x * y for x, y in zip(a, b))))
            worst_rot = max(worst_rot, 2 * s4clip.math.degrees(s4clip.math.acos(dot)))
        else:
            worst_pos = max(worst_pos, s4clip.math.dist(exact, ch["values"]) * 1000)
    summary = {"clip": info["clip_name"], "channels": len(channels), "ticks": info["ticks"],
               "mirror": mirror, "quantization_deg_max": round(worst_rot, 4), "quantization_mm_max": round(worst_pos, 3)}
    return clip, header, info["clip_name"], summary


def cmd_clip(args):
    os.makedirs(args.out, exist_ok=True)
    clip, header, name, summary = make_clip(args.pose, args.template, args.rig, not args.no_mirror, args.name)
    for ext, data in ((".clip", clip), (".clipheader", header)):
        with open(os.path.join(args.out, name + ext), "wb") as f:
            f.write(data)
    print("Готово: %s.clip и .clipheader в %s; каналов %d, сжатие до %.3f° и %.2f мм"
          % (name, args.out, summary["channels"], summary["quantization_deg_max"], summary["quantization_mm_max"]))


def cmd_trait(args):
    template = args.template
    if not template:
        name = TRAIT_CLIPS.get((args.trait, args.sex))
        if not name:
            fail("нет шаблона для черты %s (%s); есть: %s. Передайте --template"
                 % (args.trait, args.sex, ", ".join("%s/%s" % k for k in TRAIT_CLIPS)))
        template = os.path.join(TEMPLATES, name + ".clip")
    clip, header, name, summary = make_clip(args.pose, template, args.rig, not args.no_mirror)
    inst = fnv64(name)
    out = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    dbpf.write_package(out, [(CLIP_TYPE, CLIP_GROUP, inst, clip), (CLIP_HEADER_TYPE, CLIP_GROUP, inst, header)])
    # Самопроверка: пакет читается, клип в нём тот же.
    res = {r.type: r for r in dbpf.list_resources(out)}
    if res[CLIP_TYPE].data() != clip or res[CLIP_HEADER_TYPE].data() != header:
        fail("собранный пакет не совпал с клипом")
    summary.update({"package": out, "instance": "0x%016X" % inst})
    if args.report:
        json.dump(summary, open(args.report, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("Готово: %s\n  заменяет клип %s (CLIP и CLIP_HEADER, instance 0x%016X)\n  каналов %d, отражение %s, "
          "сжатие до %.3f° и %.2f мм" % (out, name, inst, summary["channels"], "да" if summary["mirror"] else "нет",
                                        summary["quantization_deg_max"], summary["quantization_mm_max"]))


def cmd_inspect(args):
    path = args.path
    if path.lower().endswith(".package"):
        for r in dbpf.list_resources(path):
            line = "%s %-11s %6d байт" % (r.key(), r.type_name, r.size)
            if r.type in (CLIP_TYPE, CLIP_HEADER_TYPE):
                c = s4clip.read_clip(r.data())
                line += "  клип %s, каналов %d, тиков %d" % (c["clip_name"], len(c["channels"]), c["ticks"])
                if fnv64(c["clip_name"]) != r.instance:
                    line += "  (instance не равен fnv64 имени!)"
            print(line)
        return
    c = s4clip.read_clip(open(path, "rb").read())
    print("клип %s (исходник %s): каналов %d, тиков %d по %.4f с"
          % (c["clip_name"], c["source_name"], len(c["channels"]), c["ticks"], c["tick"]))
    if args.channels:
        rig = s4clip.load_rig(args.rig)
        by_hash = {i["fnv32"]: n for n, i in rig.items()}
        for ch in c["channels"]:
            kind = "поворот" if ch["kind"] == s4clip.ROT else "сдвиг"
            print("  %-32s %-7s %s" % (by_hash.get(ch["fnv32"], "0x%08X" % ch["fnv32"]), kind,
                                       " ".join("%+.5f" % v for v in ch["values"])))


def cmd_hash(args):
    for name in args.names:
        print("%s: fnv32 0x%08X, fnv64 0x%016X, fnv64 с старшим битом 0x%016X"
              % (name, fnv32(name), fnv64(name), fnv64(name, True)))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--version", action="version", version="%(prog)s " + VERSION)
    sub = p.add_subparsers(dest="cmd", required=True)

    b = sub.add_parser("blend", help="JSON Poseform → .blend с позами на риге Sims 4")
    b.add_argument("poses", nargs="+", help="JSON из Poseform (get_state path / export json)")
    b.add_argument("--rig", required=True, help=".blend с ригом Sims 4 (S4AT) или .dae")
    b.add_argument("--out", required=True, help="Куда сохранить .blend")
    b.add_argument("--name", dest="names", action="append",
                   help="Имя Action (= будущего клипа); повторяйте по порядку поз")
    b.add_argument("--armature", help="Имя объекта арматуры, если их несколько")
    b.add_argument("--frames", default="0,1", help="Кадры с ключами (по умолчанию 0,1)")
    b.add_argument("--rotation-only", action="store_true", help="Без сдвига костей лица")
    b.add_argument("--report", help="Отчёт .json (по умолчанию рядом с .blend)")
    b.add_argument("--blender", help="Путь к Blender")
    b.set_defaults(func=cmd_blend)

    k = sub.add_parser("package", help=".clip из S4AT → .package")
    k.add_argument("clips", nargs="+", help=".clip; имя файла = имя клипа")
    k.add_argument("--out", required=True, help="Куда собрать .package")
    k.add_argument("--prefix", help="Добавить префикс к именам клипов")
    k.add_argument("--high-bit", action="store_true",
                   help="Старший бит в instance (не нужен, если клип ищется по имени)")
    k.set_defaults(func=cmd_package)

    t = sub.add_parser("trait", help="Поза → .package, заменяющий CAS-анимацию черты")
    t.add_argument("pose", help="JSON из Poseform (get_state path / export json)")
    t.add_argument("--out", required=True, help="Куда собрать .package")
    t.add_argument("--trait", default="romantic", help="Черта (есть шаблон: romantic)")
    t.add_argument("--sex", default="m", choices=["m", "f"], help="Пол рига черты")
    t.add_argument("--template", help="Свой шаблон .clip вместо встроенного")
    t.add_argument("--rig", default=DEFAULT_RIG, help="rig_rest.json (по умолчанию взрослый риг)")
    t.add_argument("--no-mirror", action="store_true", help="Не отражать (для клипов не из CAS)")
    t.add_argument("--report", help="Сводка .json")
    t.set_defaults(func=cmd_trait)

    c = sub.add_parser("clip", help="Поза → .clip и .clipheader по шаблону")
    c.add_argument("pose")
    c.add_argument("--template", required=True, help="Клип-шаблон версии 14")
    c.add_argument("--out", required=True, help="Папка для .clip и .clipheader")
    c.add_argument("--name", help="Новое имя клипа (по умолчанию как в шаблоне)")
    c.add_argument("--rig", default=DEFAULT_RIG)
    c.add_argument("--no-mirror", action="store_true", help="Не отражать (для клипов не из CAS)")
    c.set_defaults(func=cmd_clip)

    i = sub.add_parser("inspect", help="Ресурсы .package или каналы .clip")
    i.add_argument("path")
    i.add_argument("--channels", action="store_true", help="Для .clip: значения каналов по костям")
    i.add_argument("--rig", default=DEFAULT_RIG)
    i.set_defaults(func=cmd_inspect)

    h = sub.add_parser("hash", help="FNV-хеши имени")
    h.add_argument("names", nargs="+")
    h.set_defaults(func=cmd_hash)

    args = p.parse_args(argv)
    args.func(args)


if __name__ == "__main__":
    main()
