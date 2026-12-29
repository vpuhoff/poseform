"""CLIP v14: имя, длительность, число кадров и удерживаемая поза на заданном тике.

s4clip читает только клип с одним кадром на канал. Этот модуль снимает один ключ
и отдаёт однокадровый клип, который дальше читает уже s4clip. Кодирование позы не меняется.
"""
import struct

CLIP_VERSION = 14
S3CLIP_MAGIC = b"_pilC3S_"
FRAME_SIZE = {18: 8, 20: 12}  # тип канала → размер ключа: сдвиг / поворот


def clip_version(raw):
    if len(raw) < 12:
        raise ValueError("клип слишком короткий")
    return struct.unpack_from("<I", raw, 0)[0]


def clip_duration(raw):
    if len(raw) < 12:
        raise ValueError("клип слишком короткий")
    return struct.unpack_from("<f", raw, 8)[0]


def clip_name(raw):
    if len(raw) < 60:
        raise ValueError("в клипе нет имени")
    length, = struct.unpack_from("<I", raw, 56)
    end = 60 + length
    if length < 1 or end > len(raw):
        raise ValueError("имя клипа оборвано")
    return raw[60:end].decode("ascii")


def set_duration(raw, duration):
    data = bytearray(raw)
    struct.pack_into("<f", data, 8, float(duration))
    return bytes(data)


def codec_span(clip):
    start = clip.find(S3CLIP_MAGIC)
    if start < 4:
        raise ValueError("нет блока S3Clip")
    size, = struct.unpack_from("<I", clip, start - 4)
    if start + size != len(clip):
        raise ValueError("размер блока S3Clip не сходится")
    return start, clip[start:]


def channel_frames(clip):
    _start, codec = codec_span(clip)
    channels, palette, table = struct.unpack_from("<III", codec, 24)
    if palette:
        raise ValueError("клипы с палитрой не поддерживаются")
    if channels < 1:
        raise ValueError("в клипе нет каналов")
    return [struct.unpack_from("<H", codec, table + i * 20 + 16)[0] for i in range(channels)]


def max_frames(clip):
    frames = channel_frames(clip)
    return max(frames) if frames else 0


def extract_clip(clip, tick):
    """Оставляет на каждом канале последний ключ с тиком не больше заданного. Тик ключа ставится в 0."""
    if clip_version(clip) != CLIP_VERSION:
        raise ValueError("ожидалась версия клипа %d" % CLIP_VERSION)
    start, codec = codec_span(clip)
    channels, palette, table = struct.unpack_from("<III", codec, 24)
    if palette:
        raise ValueError("клипы с палитрой не поддерживаются")
    data_start = min(struct.unpack_from("<I", codec, table + i * 20)[0] for i in range(channels))
    head, data = bytearray(codec[:data_start]), bytearray()
    for i in range(channels):
        entry = table + i * 20
        off, = struct.unpack_from("<I", codec, entry)
        frames, kind = struct.unpack_from("<HB", codec, entry + 16)
        size = FRAME_SIZE.get(kind)
        if size is None:
            raise ValueError("канал %d: тип %d не поддерживается" % (i, kind))
        keys = [codec[off + f * size:off + (f + 1) * size] for f in range(frames)]
        chosen = [k for k in keys if struct.unpack_from("<H", k)[0] <= tick]
        if not chosen:
            raise ValueError("на тике %d ещё нет ключа канала" % tick)
        key = chosen[-1]
        struct.pack_into("<I", head, entry, data_start + len(data))
        struct.pack_into("<H", head, entry + 16, 1)
        data += b"\0\0" + key[2:]
    packed = bytes(head + data)
    return clip[:start - 4] + struct.pack("<I", len(packed)) + packed


def hold_clip(clip, tick):
    """Однокадровый клип. Без tick многокадровый клип не принимается: тик 0 — A-поза."""
    frames = max_frames(clip)
    if frames <= 1:
        return clip if tick is None else extract_clip(clip, tick)
    if tick is None:
        raise ValueError("в клипе несколько кадров на канал, укажите tick. Тик 0 — A-поза, дальше участок, где поза уже удерживается")
    return extract_clip(clip, tick)
