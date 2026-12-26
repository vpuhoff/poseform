"""Чтение и запись пакетов Sims 4 (DBPF 2.1) без сторонних библиотек.

Чтение: list_resources(path) → [Resource]; Resource.data() распаковывает zlib/без сжатия.
Запись: write_package(path, [(type, group, instance, bytes)], compress=True) — zlib, как Sims 4 Studio.
"""
import struct
import zlib
from dataclasses import dataclass

TYPE_NAMES = {
    0x6B20C4F3: "CLIP", 0xBC4A5044: "CLIP_HEADER", 0x220557DA: "STBL", 0x545AC67A: "SIMDATA",
    0x62E94D38: "XML_TUNING", 0x03B33DDF: "TUNING", 0x0333406C: "XML_TUNING2", 0xCB5FDDC7: "TRAIT",
    0x7DF2169C: "SNIPPET", 0x00B2D882: "DDS", 0x3453CF95: "RLE2", 0x2F7D0004: "PNG",
    0x0166038C: "NAMEMAP", 0xE882D22F: "INTERACTION", 0x6017E896: "BUFF",
}


@dataclass
class Resource:
    type: int
    group: int
    instance: int
    offset: int
    packed_size: int
    size: int
    compression: int
    raw: bytes

    @property
    def type_name(self):
        return TYPE_NAMES.get(self.type, "%08X" % self.type)

    def data(self):
        body = self.raw[self.offset:self.offset + self.packed_size]
        if self.compression == 0x0000:
            return body
        if self.compression == 0x5A42:  # zlib
            return zlib.decompress(body)
        if self.compression == 0xFFFF:
            return _refpack(body)
        raise ValueError("сжатие 0x%04X не поддерживается" % self.compression)

    def key(self):
        return "%08X:%08X:%016X" % (self.type, self.group, self.instance)


def list_resources(path):
    raw = open(path, "rb").read()
    if raw[:4] != b"DBPF":
        raise ValueError("%s: не DBPF" % path)
    major, minor = struct.unpack_from("<II", raw, 4)
    count = struct.unpack_from("<I", raw, 36)[0]
    index_pos = struct.unpack_from("<Q", raw, 64)[0] or struct.unpack_from("<I", raw, 40)[0]
    flags = struct.unpack_from("<I", raw, index_pos)[0]
    pos = index_pos + 4
    const = {}
    for i, name in enumerate(("type", "group", "inst_hi")):
        if flags & (1 << i):
            const[name] = struct.unpack_from("<I", raw, pos)[0]
            pos += 4
    out = []
    for _ in range(count):
        vals = {}
        for name in ("type", "group", "inst_hi"):
            if name in const:
                vals[name] = const[name]
            else:
                vals[name] = struct.unpack_from("<I", raw, pos)[0]
                pos += 4
        inst_lo, offset, packed, size = struct.unpack_from("<IIII", raw, pos)
        pos += 16
        compression = struct.unpack_from("<H", raw, pos)[0]
        pos += 4  # compression + committed
        packed &= 0x7FFFFFFF
        out.append(Resource(vals["type"], vals["group"], (vals["inst_hi"] << 32) | inst_lo,
                            offset, packed, size, compression, raw))
    return out


def write_package(path, resources, compress=True):
    """resources: [(type, group, instance, bytes)]; compress — zlib (0x5A42), иначе без сжатия."""
    header_size = 96
    body = bytearray()
    entries = []
    for t, g, inst, data in resources:
        packed = zlib.compress(data, 9) if compress else data
        entries.append((t, g, inst, header_size + len(body), len(packed), len(data),
                        0x5A42 if compress else 0x0000))
        body += packed
    index = bytearray(struct.pack("<I", 0))
    for t, g, inst, off, packed_size, size, comp in entries:
        index += struct.pack("<IIIIIIIHH", t, g, inst >> 32, inst & 0xFFFFFFFF, off,
                             packed_size | 0x80000000, size, comp, 1)
    index_pos = header_size + len(body)
    header = bytearray(header_size)
    header[0:4] = b"DBPF"
    struct.pack_into("<II", header, 4, 2, 1)
    struct.pack_into("<I", header, 36, len(entries))
    struct.pack_into("<I", header, 44, len(index))
    struct.pack_into("<I", header, 60, 3)
    struct.pack_into("<Q", header, 64, index_pos)
    with open(path, "wb") as f:
        f.write(header + body + index)


def _refpack(data):
    """Распаковка RefPack (сжатие 0xFFFF), встречается в старых пакетах."""
    pos = 2
    flags = data[0]
    size_len = 4 if flags & 0x80 else 3
    size = int.from_bytes(data[pos:pos + size_len], "big")
    pos += size_len
    out = bytearray()
    while pos < len(data) and len(out) < size:
        b0 = data[pos]
        if b0 < 0x80:
            b1 = data[pos + 1]
            plain, copy, off = b0 & 3, ((b0 >> 2) & 7) + 3, ((b0 & 0x60) << 3) + b1 + 1
            pos += 2
        elif b0 < 0xC0:
            b1, b2 = data[pos + 1], data[pos + 2]
            plain, copy, off = b1 >> 6, (b0 & 0x3F) + 4, ((b1 & 0x3F) << 8) + b2 + 1
            pos += 3
        elif b0 < 0xE0:
            b1, b2, b3 = data[pos + 1], data[pos + 2], data[pos + 3]
            plain, copy = b0 & 3, ((b0 & 0x0C) << 6) + b3 + 5
            off = ((b0 & 0x10) << 12) + (b1 << 8) + b2 + 1
            pos += 4
        else:
            plain = ((b0 & 0x1F) << 2) + 4 if b0 < 0xFC else b0 & 3
            copy, off = 0, 0
            pos += 1
        out += data[pos:pos + plain]
        pos += plain
        for _ in range(copy):
            out.append(out[-off])
    return bytes(out)


if __name__ == "__main__":
    import sys
    for r in list_resources(sys.argv[1]):
        print(r.key(), r.type_name, r.size, "сжатие 0x%04X" % r.compression)
