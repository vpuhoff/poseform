"""Разбор и проверка .package позы Sims 4: CAS-замена клипа черты или набор Pose Player.

python3 package_inspect.py inspect файл.package
python3 package_inspect.py check файл.package [--kind cas|pose_player]
Печатает JSON. Команда check при ошибках выходит с кодом 1.
"""
import json
import struct
import sys

HERE = __import__("os").path.dirname(__import__("os").path.abspath(__file__))
sys.path.insert(0, __import__("os").path.join(HERE, "..", "sims4_export", "tools"))
sys.path.insert(0, HERE)
import dbpf  # noqa: E402
import clip_tick  # noqa: E402

CLIP, CLIP_HEADER = 0x6B20C4F3, 0xBC4A5044
SNIPPET, STBL, ICON, DDS = 0x7DF2169C, 0x220557DA, 0x2F7D0004, 0x00B2D882
FNV32_OFFSET, FNV32_PRIME = 0x811C9DC5, 0x01000193
FNV64_OFFSET, FNV64_PRIME = 0xCBF29CE484222325, 0x00000100000001B3


def fnv32(text):
    h = FNV32_OFFSET
    for b in text.lower().encode("utf-8"):
        h = (h * FNV32_PRIME) & 0xFFFFFFFF
        h ^= b
    return h


def fnv64(text):
    h = FNV64_OFFSET
    for b in text.lower().encode("utf-8"):
        h = (h * FNV64_PRIME) & 0xFFFFFFFFFFFFFFFF
        h ^= b
    return h


def is_cas_clip_name(name):
    return name.lower().startswith("a_cas_")


def read_stbl(raw):
    if raw[:4] != b"STBL" or struct.unpack_from("<H", raw, 4)[0] != 5:
        raise ValueError("таблица строк не STBL v5")
    if raw[6] != 0:
        raise ValueError("сжатые строки внутри STBL этот проверщик не читает")
    count, = struct.unpack_from("<Q", raw, 7)
    if raw[15:17] != b"\0\0":
        raise ValueError("после числа строк должны быть два нулевых байта")
    size, = struct.unpack_from("<I", raw, 17)
    pos, total, found = 21, 0, {}
    for _ in range(count):
        if pos + 7 > len(raw):
            raise ValueError("таблица строк оборвалась")
        key, _flags, length = struct.unpack_from("<IBH", raw, pos)
        pos += 7
        text = raw[pos:pos + length]
        if len(text) != length:
            raise ValueError("строка короче заявленной длины")
        found[key] = text.decode("utf-8")
        total += length + 1
        pos += length
    if pos != len(raw):
        raise ValueError("после строк остались лишние байты")
    if total != size:
        raise ValueError("размер строк %d, а обход дал %d" % (size, total))
    return found


def xml_text(xml, field):
    token = '<T n="%s">' % field
    if token not in xml:
        return None
    return xml.split(token, 1)[1].split("</T>", 1)[0]


def load_resources(path):
    try:
        listed = dbpf.list_resources(path)
    except Exception as exc:
        raise ValueError(str(exc))
    out = []
    for r in listed:
        try:
            data = r.data()
        except Exception as exc:
            raise ValueError("%s: %s" % (r.key(), exc))
        out.append({"type": r.type, "group": r.group, "instance": r.instance, "name": r.type_name, "size": len(data), "data": data})
    return out


def clip_info(raw):
    info = {
        "name": clip_tick.clip_name(raw),
        "version": clip_tick.clip_version(raw),
        "duration": clip_tick.clip_duration(raw),
        "frames": None,
        "error": None,
    }
    try:
        frames = clip_tick.channel_frames(raw)
        info["frames"] = sorted(set(frames))
        info["channels"] = len(frames)
    except Exception as exc:
        info["error"] = str(exc)
    return info


def inspect(path):
    resources = load_resources(path)
    clips = []
    for r in resources:
        if r["type"] != CLIP:
            continue
        item = clip_info(r["data"])
        item.update({
            "group": r["group"],
            "instance": "%016X" % r["instance"],
            "hash_ok": r["instance"] == fnv64(item["name"]),
            "fnv64": "%016X" % fnv64(item["name"]),
            "header": any(h["type"] == CLIP_HEADER and h["group"] == r["group"] and h["instance"] == r["instance"] for h in resources),
        })
        clips.append(item)
    snippets = [r for r in resources if r["type"] == SNIPPET]
    tables = [r for r in resources if r["type"] == STBL]
    icons = [r for r in resources if r["type"] == ICON]
    dds = [r for r in resources if r["type"] == DDS]
    has_snippet = bool(snippets)
    cas = any(is_cas_clip_name(c["name"]) for c in clips)
    if has_snippet and cas:
        kind = "mixed"
    elif has_snippet:
        kind = "pose_player"
    elif cas and clips:
        kind = "cas"
    else:
        kind = "unknown"
    snippet = None
    if snippets:
        xml = snippets[0]["data"].decode("utf-8", "replace")
        pack = xml.split(' n="', 1)[1].split('"', 1)[0] if ' n="' in xml else ""
        snippet = {
            "instance": "%016X" % snippets[0]["instance"],
            "group": "%08X" % snippets[0]["group"],
            "pack": pack,
            "fnv64_hi": ("%016X" % (fnv64(pack) | 0x8000000000000000)) if pack else None,
            "class": xml.split('c="', 1)[1].split('"', 1)[0] if 'c="' in xml else "",
            "pose_name": xml_text(xml, "pose_name"),
        }
    return {
        "kind": kind,
        "resources": [{"type": r["name"], "group": "%08X" % r["group"], "instance": "%016X" % r["instance"], "size": r["size"]} for r in resources],
        "clips": [{k: v for k, v in c.items()} for c in clips],
        "snippet": snippet,
        "stbl": len(tables),
        "icon_png": len(icons),
        "icon_dds": len(dds),
    }


def check_cas(resources, expect=None):
    errors = []
    clips = [r for r in resources if r["type"] == CLIP]
    headers = [r for r in resources if r["type"] == CLIP_HEADER]
    if len(resources) != 2 or len(clips) != 1 or len(headers) != 1:
        errors.append("в CAS-пакете должны быть ровно CLIP и CLIP_HEADER")
    if not clips:
        return errors
    clip = clips[0]
    try:
        info = clip_info(clip["data"])
    except Exception as exc:
        return errors + ["клип не читается: %s" % exc]
    name = info["name"]
    if clip["group"] != 0:
        errors.append("группа CLIP должна быть 0")
    if expect and name != expect:
        errors.append("имя клипа %s, ожидалось %s" % (name, expect))
    if clip["instance"] != fnv64(name):
        errors.append("instance %016X не равен FNV-64 имени" % clip["instance"])
    if info["version"] != 14:
        errors.append("CLIP должен быть версии 14")
    if info["error"]:
        errors.append(info["error"])
    elif not info["frames"] or info["frames"] != [1]:
        errors.append("на каждом канале должен быть один кадр")
    if headers:
        header = headers[0]
        if header["group"] != 0 or header["instance"] != clip["instance"]:
            errors.append("CLIP_HEADER должен иметь ту же группу и instance")
        try:
            if clip_tick.clip_name(header["data"]) != name:
                errors.append("имя в заголовке не совпадает с клипом")
        except Exception as exc:
            errors.append("заголовок клипа не читается: %s" % exc)
    return errors


def check_pose_player(resources):
    errors = []
    snippets = [r for r in resources if r["type"] == SNIPPET]
    xml, snippet_id = "", 0
    if len(snippets) != 1:
        errors.append("snippet должен быть один, найдено %d" % len(snippets))
    else:
        snippet_id = snippets[0]["instance"]
        if snippets[0]["group"] != 0:
            errors.append("группа snippet должна быть 0")
        xml = snippets[0]["data"].decode("utf-8")
        if 'c="PosePackInstance"' not in xml or 'm="poseplayer"' not in xml:
            errors.append("snippet должен быть PosePackInstance модуля poseplayer")
        if xml_text(xml, "s4s_mod_type") != "POSE_PACK":
            errors.append("s4s_mod_type должен быть POSE_PACK")

    strings = {}
    tables = [r for r in resources if r["type"] == STBL]
    if not tables:
        errors.append("нет таблицы строк")
    for table in tables:
        if table["group"] != 0x80000000:
            errors.append("группа STBL %016X должна быть 80000000" % table["instance"])
        try:
            parsed = read_stbl(table["data"])
        except ValueError as exc:
            errors.append("STBL %016X: %s" % (table["instance"], exc))
            continue
        if strings and parsed != strings:
            errors.append("STBL %016X отличается от первой локали" % table["instance"])
        strings = strings or parsed

    pose_name = xml_text(xml, "pose_name") if xml else None
    pack_name = xml.split(' n="', 1)[1].split('"', 1)[0] if ' n="' in xml else None
    if pack_name:
        expect = fnv64(pack_name) | 0x8000000000000000
        if snippet_id != expect:
            errors.append("instance snippet %016X, ожидался %016X" % (snippet_id, expect))
        if ('s="%d"' % expect) not in xml:
            errors.append("атрибут s не совпадает с instance snippet")
    by_key = {(r["type"], r["group"], r["instance"]): r for r in resources}
    if pose_name:
        if is_cas_clip_name(pose_name):
            errors.append("в наборе лежит клип черты CAS, нужен отдельный клип набора")
        pose_id = fnv64(pose_name)
        clip = by_key.get((CLIP, 0, pose_id))
        header = by_key.get((CLIP_HEADER, 0, pose_id))
        if clip is None or header is None:
            errors.append("нет клипа или заголовка для %s (%016X)" % (pose_name, pose_id))
        else:
            try:
                name = clip_tick.clip_name(clip["data"])
            except Exception as exc:
                errors.append("клип набора не читается: %s" % exc)
                name = ""
            if name and name != pose_name:
                errors.append("имя внутри клипа %s, а pose_name %s" % (name, pose_name))
            if name and is_cas_clip_name(name):
                errors.append("клип набора назван как клип черты CAS")
            try:
                frames = clip_tick.channel_frames(clip["data"])
                if any(n != 1 for n in frames):
                    errors.append("на каждом канале клипа набора должен быть один кадр")
            except Exception as exc:
                errors.append(str(exc))

    for r in resources:
        if r["type"] == CLIP:
            try:
                name = clip_tick.clip_name(r["data"])
            except Exception:
                continue
            if is_cas_clip_name(name):
                errors.append("клип черты CAS %s нельзя класть в набор Pose Player" % name)

    for field in ("display_name", "description", "creator_name", "pose_display_name", "pose_description"):
        value = xml_text(xml, field) if xml else None
        if not value or not value.startswith("0x"):
            errors.append("%s должен быть ключом STBL" % field)
            continue
        key = int(value, 16)
        if key not in strings:
            errors.append("%s ссылается на ключ %s, которого нет в STBL" % (field, value))

    icon = xml_text(xml, "icon") if xml else None
    if not icon or icon.count(":") != 2:
        errors.append("в snippet нет ключа иконки")
    else:
        inst = int(icon.split(":")[2], 16)
        image = by_key.get((ICON, 0, inst))
        if image is None:
            errors.append("иконка из XML не найдена как PNG 2F7D0004")
        elif image["data"][:8] != b"\x89PNG\r\n\x1a\n":
            errors.append("иконка не PNG")
        else:
            width, height = struct.unpack(">II", image["data"][16:24])
            if (width, height) != (64, 64):
                errors.append("иконка %dx%d, нужна 64x64" % (width, height))
    return errors


def check(path, kind=None):
    report = inspect(path)
    kind = kind or report["kind"]
    resources = load_resources(path)
    if kind == "cas":
        errors = check_cas(resources)
    elif kind == "pose_player":
        errors = check_pose_player(resources)
    elif kind == "mixed":
        errors = ["в пакете сразу клип черты CAS и snippet Pose Player"]
    else:
        errors = ["не удалось понять тип пакета: нет клипа черты CAS и нет snippet Pose Player"]
    return {"ok": not errors, "kind": kind, "errors": errors, "inspect": report}


def main(argv):
    if len(argv) < 2:
        raise SystemExit("нужны команда inspect или check и путь к package")
    cmd, path = argv[0], argv[1]
    kind = None
    if "--kind" in argv:
        kind = argv[argv.index("--kind") + 1]
        if kind not in ("cas", "pose_player"):
            raise SystemExit("kind: cas или pose_player")
    try:
        if cmd == "inspect":
            print(json.dumps(inspect(path), ensure_ascii=False))
            return
        if cmd == "check":
            result = check(path, kind)
            print(json.dumps(result, ensure_ascii=False))
            if not result["ok"]:
                sys.exit(1)
            return
        raise SystemExit("команда: inspect или check")
    except SystemExit:
        raise
    except Exception as exc:
        print(json.dumps({"ok": False, "errors": [str(exc)]}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
