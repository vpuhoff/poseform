"""Читает позу рига Sims 4 из .package и пишет JSON в формате Poseform.

Скрипты sims4_export только читаются: пакет разбирает dbpf, клип — s4clip.
Многокадровый клип сначала сводится к одному ключу через clip_tick.

Запуск:
  python3 package_pose.py file.package --out pose.json [--clip имя] [--tick n] [--no-mirror]
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
EXPORT = os.path.join(HERE, "..", "sims4_export", "tools")
sys.path.insert(0, EXPORT)
sys.path.insert(0, HERE)
import dbpf  # noqa: E402
import s4clip  # noqa: E402
import clip_tick  # noqa: E402

CLIP = 0x6B20C4F3
RIG = os.path.join(HERE, "..", "sims4_export", "data", "rig_rest_adult.json")
NEEDED = ("ROOT_bind", "Pelvis", "Head", "L_Hand", "R_Hand")


def log(msg):
    print("[poseform_package] " + msg, flush=True)


def fail(msg):
    log("ошибка: " + msg)
    sys.exit(1)


def short_name(name):
    if name.startswith("b__"):
        name = name[3:]
        if name.endswith("__"):
            name = name[:-2]
    return name


def xyzw(q):
    q = s4clip.q_norm(q)
    if q[3] < 0:
        q = tuple(-v for v in q)
    return [q[0], q[1], q[2], q[3]]


def clip_worlds(clip):
    data = json.load(open(RIG, encoding="utf-8"))
    info = s4clip.read_clip(clip)
    rot = {c["fnv32"]: c["values"] for c in info["channels"] if c["kind"] == s4clip.ROT}
    pos = {c["fnv32"]: c["values"] for c in info["channels"] if c["kind"] == s4clip.POS}
    bones = {b["name"]: b for b in data["bones"]}
    world = {}

    def solve(name):
        if name in world:
            return world[name]
        b = bones[name]
        h = int(b["fnv32"], 16)
        rl = b["rest_local"]
        local = s4clip.Xf.from_qt(rot.get(h, rl["rotation_xyzw"]), pos.get(h, rl["translation"]))
        if b["parent"] is None:
            w = s4clip.Xf.from_qt(b["rest_world_game"]["rotation_xyzw"], b["rest_world_game"]["translation"])
        else:
            w = solve(b["parent"]) @ local
        world[name] = w
        return w

    for name in bones:
        solve(name)
    return data, info, world


def cas_worlds(rig, world, mirror):
    out = {}
    for name, info in rig.items():
        if not mirror:
            out[name] = world[name]
            continue
        other = s4clip.mirror_name(name)
        if other not in rig:
            other = name
        out[name] = s4clip.MIRROR @ world[other] @ rig[other]["rest"].inv() @ s4clip.MIRROR @ info["rest"]
    return out


def delta_rotation(posed, rest):
    # W = T · D · R_rest, как в Poseform: rotation — поворот относительно покоя.
    dm = tuple(tuple(sum(posed.m[i][k] * rest.m[j][k] for k in range(3)) for j in range(3)) for i in range(3))
    return s4clip.m_to_q(dm)


def pick_clip(path, clip_name, tick):
    try:
        resources = dbpf.list_resources(path)
    except Exception as exc:
        fail(str(exc))
    clips = []
    for r in resources:
        if r.type != CLIP:
            continue
        try:
            data = r.data()
            name = clip_tick.clip_name(data)
        except Exception as exc:
            fail("клип в пакете не читается: %s" % exc)
        clips.append((name, data))
    if not clips:
        fail("в пакете нет клипа CLIP")
    names = [c[0] for c in clips]
    chosen = None
    if clip_name:
        for name, data in clips:
            if name == clip_name:
                chosen = data
                break
        if chosen is None:
            fail("нет клипа '%s'. Есть: %s" % (clip_name, ", ".join(names)))
    elif len(clips) > 1:
        fail("в пакете несколько клипов, укажите clip: %s" % ", ".join(names))
    else:
        chosen = clips[0][1]
    try:
        held = clip_tick.hold_clip(chosen, tick)
        info = s4clip.read_clip(held)
    except Exception as exc:
        fail("клип в пакете не читается: %s" % exc)
    return held, info, names


def extract(path, clip_name, mirror, tick=None):
    clip, info, names = pick_clip(path, clip_name, tick)
    data, _, world = clip_worlds(clip)
    rig = s4clip.load_rig(RIG)
    posed = cas_worlds(rig, world, mirror)

    bones, rotations = [], {}
    index = {}
    for b in data["bones"]:
        name = b["name"]
        short = short_name(name)
        parent = index.get(b["parent"]) if b["parent"] else None
        index[name] = len(bones)
        xf = posed[name]
        rest = rig[name]["rest"]
        rotation = xyzw(delta_rotation(xf, rest))
        bones.append({
            "name": short, "parent": parent,
            "position": [xf.t[0], xf.t[1], xf.t[2]],
            "rest": [rest.t[0], rest.t[1], rest.t[2]],
            "rotation": rotation,
        })
        rotations[short] = rotation

    for need in NEEDED:
        if need not in rotations:
            fail("в позе нет кости %s — это не риг Sims 4" % need)

    floor = min((b["position"][1] for b in bones if b["name"] in ("L_Foot", "R_Foot", "L_Toe", "R_Toe")), default=0.0)
    if abs(floor) > 1e-6:
        for bone in bones:
            bone["position"][1] -= floor

    return {
        "state": {"body": 100, "hands": 100, "face": 100, "mirror": False},
        "pose": {"bones": rotations},
        "axes": "Y up, Z forward",
        "bones": bones,
        "report": {
            "clip": info["clip_name"],
            "channels": len(info["channels"]),
            "bones": len(bones),
            "mirror": mirror,
            "clips": names,
            "tick": tick,
        },
    }


def main(argv):
    import argparse
    p = argparse.ArgumentParser(prog="package_pose.py")
    p.add_argument("path")
    p.add_argument("--out", required=True)
    p.add_argument("--clip")
    p.add_argument("--tick", type=int)
    p.add_argument("--no-mirror", action="store_true")
    args = p.parse_args(argv)
    try:
        data = extract(args.path, args.clip, not args.no_mirror, args.tick)
    except SystemExit:
        raise
    except Exception as exc:
        fail(str(exc))
    report = data.pop("report")
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    log(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as exc:
        fail(str(exc))
