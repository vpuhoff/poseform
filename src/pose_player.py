"""Собирает набор Pose Player из уже записанного однокадрового клипа Poseform.

Клип пишет sims4_export без зеркала CAS. Этот скрипт даёт клипу новое имя,
ставит длительность, snippet, STBL и иконку и собирает .package через dbpf.
"""
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "sims4_export", "tools"))
sys.path.insert(0, HERE)
import dbpf  # noqa: E402
import s4clip  # noqa: E402
import clip_tick  # noqa: E402
from package_inspect import CLIP, CLIP_HEADER, ICON, SNIPPET, STBL, fnv32, fnv64, is_cas_clip_name  # noqa: E402

LOCALES = (0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 17, 18, 19, 21)
SHORT_DURATION = 0.06666667
SNIPPET_XML = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<I s="{instance}" n="{pack_name}" c="PosePackInstance" i="snippet" m="poseplayer">'
    '<T n="s4s_mod_type">POSE_PACK</T>'
    '<T n="display_name">0x{display}</T>'
    '<T n="sort_name">{sort_name}</T>'
    '<T n="description">0x{description}</T>'
    '<T n="creator_name">0x{author}</T>'
    '<T n="icon">2f7d0004:00000000:{icon}</T>'
    '<L n="pose_list"><U>'
    '<T n="pose_name">{pose_name}</T>'
    '<T n="pose_display_name">0x{pose_display}</T>'
    '<T n="pose_description">0x{pose_description}</T>'
    '<T n="sort_order">1</T>'
    '<T n="icon">2f7d0004:00000000:{icon}</T>'
    '</U></L></I>'
)


def fail(msg):
    print("ошибка: " + msg, file=sys.stderr)
    sys.exit(1)


def xml_escape(text):
    return (text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;"))


def write_stbl(entries):
    body = b""
    for key, text in entries:
        raw = text.encode("utf-8")
        body += struct.pack("<IBH", key, 0, len(raw)) + raw
    total = sum(len(text.encode("utf-8")) + 1 for _, text in entries)
    return b"STBL" + struct.pack("<HBQ", 5, 0, len(entries)) + b"\0\0" + struct.pack("<I", total) + body


def rename_clip(raw, name):
    info = s4clip.read_clip(raw)
    channels = [(c["fnv32"], c["kind"], c["values"]) for c in info["channels"]]
    return s4clip.write_clip(raw, channels, name)


def sample_duration(path):
    if not path:
        return SHORT_DURATION
    clips = [r.data() for r in dbpf.list_resources(path) if r.type == CLIP]
    if not clips:
        fail("в образце нет клипа")
    return clip_tick.clip_duration(clips[0])


def png64(path):
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        fail("иконка должна быть PNG")
    width, height = struct.unpack(">II", data[16:24])
    if (width, height) != (64, 64):
        fail("иконка %dx%d, нужна 64x64" % (width, height))
    return data


def build(clip_path, header_path, icon_path, out, pack_name, pose_name, display, description, pose_display, pose_description, author, sample=None):
    if is_cas_clip_name(pose_name):
        fail("имя клипа набора не должно быть клипом черты CAS")
    clip = rename_clip(open(clip_path, "rb").read(), pose_name)
    header = s4clip.write_clip(clip, [])
    duration = sample_duration(sample)
    clip, header = clip_tick.set_duration(clip, duration), clip_tick.set_duration(header, duration)
    icon = png64(icon_path)
    keys = {
        "display": fnv32(pack_name + ":display"),
        "description": fnv32(pack_name + ":description"),
        "author": fnv32(pack_name + ":author"),
        "pose_display": fnv32(pack_name + ":pose_display"),
        "pose_description": fnv32(pack_name + ":pose_description"),
    }
    strings = [
        (keys["display"], display),
        (keys["description"], description),
        (keys["author"], author),
        (keys["pose_display"], pose_display),
        (keys["pose_description"], pose_description),
    ]
    table = write_stbl(strings)
    pack_id = fnv64(pack_name) | 0x8000000000000000
    pose_id = fnv64(pose_name)
    icon_id = fnv64(pack_name + "_icon")
    xml = SNIPPET_XML.format(
        instance=pack_id,
        pack_name=xml_escape(pack_name),
        display="%08X" % keys["display"],
        sort_name=xml_escape(display),
        description="%08X" % keys["description"],
        author="%08X" % keys["author"],
        icon="%016x" % icon_id,
        pose_name=xml_escape(pose_name),
        pose_display="%08X" % keys["pose_display"],
        pose_description="%08X" % keys["pose_description"],
    )
    resources = [
        (CLIP, 0, pose_id, clip),
        (CLIP_HEADER, 0, pose_id, header),
        (SNIPPET, 0, pack_id, xml.encode("utf-8")),
        (ICON, 0, icon_id, icon),
    ]
    base = fnv64(pack_name + "_stbl") & 0x00FFFFFFFFFFFFFF
    for locale in LOCALES:
        resources.append((STBL, 0x80000000, (locale << 56) | base, table))
    dbpf.write_package(out, resources)
    return {
        "package": out,
        "pack": pack_name,
        "pose": pose_name,
        "instance": "%016X" % pose_id,
        "duration": duration,
        "locales": len(LOCALES),
        "strings": len(strings),
    }


def main(argv):
    import argparse
    p = argparse.ArgumentParser(prog="pose_player.py")
    p.add_argument("--clip", required=True)
    p.add_argument("--header", required=True, help="Не используется: заголовок пишется из клипа")
    p.add_argument("--icon", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--pack-name", required=True)
    p.add_argument("--pose-name", required=True)
    p.add_argument("--display", required=True)
    p.add_argument("--description", required=True)
    p.add_argument("--pose-display", required=True)
    p.add_argument("--pose-description", required=True)
    p.add_argument("--author", required=True)
    p.add_argument("--sample")
    args = p.parse_args(argv)
    try:
        report = build(args.clip, args.header, args.icon, args.out, args.pack_name, args.pose_name,
                       args.display, args.description, args.pose_display, args.pose_description, args.author, args.sample)
    except SystemExit:
        raise
    except Exception as exc:
        fail(str(exc))
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1:])
