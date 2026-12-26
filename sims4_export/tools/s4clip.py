"""Клип Sims 4 (ресурс CLIP 0x6B20C4F3, версия 14) из позы Poseform — без Blender.

Устройство клипа:
  преамбула: version, flags, duration, начальный поворот и сдвиг, 3 хеша, имя клипа,
             цепочки IK и слоты (копируются из шаблона как есть), u32 размер блока;
  блок S3Clip: заголовок 48 байт ('_pilC3S_' — это '_S3Clip_' задом наперёд),
             каналы по 20 байт, имя клипа и исходника, данные кадров.
Канал: смещение данных, FNV-32 кости, offset, scale, число кадров, тип, подтип.
  подтип 2, тип 20 — поворот xyzw, 4 × u16 по 12 бит;
  подтип 1, тип 18 — сдвиг xyz, u32 из 3 × 10 бит.
Кадр: u16 тик, u16 знаки (бит i — минус у компоненты i), значения.
Значение = offset ± scale · idx / max, offset и scale — середина и полуразмах компонент.

Поза из Poseform показывается в CAS зеркально, поэтому для клипов CAS её нужно отразить
(mirror=True): книга в правой руке на экране — кости b__L_* в клипе.
"""
import json
import math
import os
import struct

ROT, POS = (2, 20), (1, 18)  # (подтип, тип)
MAX12, MAX10 = 4095, 1023
MIN_SCALE = 1e-4
S3CLIP_MAGIC = b"_pilC3S_"
CLIP_VERSION = 14


# --------------------------------------------------------------------------- математика

def q_mul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz)


def q_norm(q):
    n = math.sqrt(sum(v * v for v in q)) or 1.0
    return tuple(v / n for v in q)


def q_to_m(q):
    x, y, z, w = q_norm(q)
    return ((1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)),
            (2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)),
            (2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)))


def m_to_q(m):
    t = m[0][0] + m[1][1] + m[2][2]
    if t > 0:
        s = math.sqrt(t + 1.0) * 2
        q = ((m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, 0.25 * s)
    elif m[0][0] > m[1][1] and m[0][0] > m[2][2]:
        s = math.sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]) * 2
        q = (0.25 * s, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s)
    elif m[1][1] > m[2][2]:
        s = math.sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]) * 2
        q = ((m[0][1] + m[1][0]) / s, 0.25 * s, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s)
    else:
        s = math.sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]) * 2
        q = ((m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, 0.25 * s, (m[1][0] - m[0][1]) / s)
    return q_norm(q)


class Xf:
    """Жёсткое преобразование: матрица 3×3 (может быть с отражением) и сдвиг."""
    __slots__ = ("m", "t")

    def __init__(self, m=((1, 0, 0), (0, 1, 0), (0, 0, 1)), t=(0.0, 0.0, 0.0)):
        self.m, self.t = m, tuple(t)

    @classmethod
    def from_qt(cls, q, t):
        return cls(q_to_m(q), t)

    def __matmul__(self, o):
        m = tuple(tuple(sum(self.m[i][k] * o.m[k][j] for k in range(3)) for j in range(3)) for i in range(3))
        t = tuple(sum(self.m[i][k] * o.t[k] for k in range(3)) + self.t[i] for i in range(3))
        return Xf(m, t)

    def inv(self):
        # Для ортогональной матрицы (в т.ч. с отражением) обратная — транспонированная.
        mt = tuple(tuple(self.m[j][i] for j in range(3)) for i in range(3))
        t = tuple(-sum(mt[i][k] * self.t[k] for k in range(3)) for i in range(3))
        return Xf(mt, t)

    def quat(self):
        return m_to_q(self.m)


MIRROR = Xf(((-1, 0, 0), (0, 1, 0), (0, 0, 1)))


# --------------------------------------------------------------------------- риг и поза

def load_rig(path):
    """rig_rest.json: имя, fnv32, родитель, rest_local и rest_world_game по каждой кости."""
    data = json.load(open(path, encoding="utf-8"))
    rig = {}
    for b in data["bones"]:
        w = b["rest_world_game"]
        rig[b["name"]] = {"parent": b["parent"], "fnv32": int(b["fnv32"], 16),
                          "rest": Xf.from_qt(w["rotation_xyzw"], w["translation"])}
    return rig


def mirror_name(name):
    if "_L_" in name:
        return name.replace("_L_", "_R_")
    if "_R_" in name:
        return name.replace("_R_", "_L_")
    return name


def full_name(short):
    return short if short.startswith("b__") else "b__" + short + "__"


def _rig_name(rig, short):
    for cand in ("b__" + short + "__", "b__" + short, short):
        if cand in rig:
            return cand
    return None


def pose_world(rig, pose_json):
    """Мировые преобразования костей в CAS-виде: W_cas(b) = T(position) · D · R_rest(b)."""
    data = json.load(open(pose_json, encoding="utf-8")) if isinstance(pose_json, str) else pose_json
    bones = data.get("bones")
    if not bones:
        raise ValueError("нет bones — это не JSON Poseform")
    world = {}
    for b in bones:
        name = _rig_name(rig, b["name"])
        if name is None:
            continue
        rest = rig[name]["rest"]
        d = q_to_m(b["rotation"])
        m = tuple(tuple(sum(d[i][k] * rest.m[k][j] for k in range(3)) for j in range(3)) for i in range(3))
        world[name] = Xf(m, b["position"])
    for name, info in rig.items():  # кости без данных — в покое
        world.setdefault(name, info["rest"])
    return world


def local_transforms(rig, world, mirror=True):
    """Локальные преобразования для каналов клипа.

    W(b) = S · W_cas(m) · Rest(m)⁻¹ · S · Rest(b) при отражении (m — парная кость);
    local(b) = W(родитель)⁻¹ · W(b); у b__ROOT_bind__ родитель — b__ROOT__ в покое.
    """
    w = {}
    for name, info in rig.items():
        if mirror:
            m = mirror_name(name)
            if m not in rig:
                m = name
            w[name] = MIRROR @ world[m] @ rig[m]["rest"].inv() @ MIRROR @ info["rest"]
        else:
            w[name] = world[name]
    local = {}
    for name, info in rig.items():
        parent = info["parent"]
        if parent is None:
            continue
        pw = rig[parent]["rest"] if name == "b__ROOT_bind__" else w[parent]
        local[name] = pw.inv() @ w[name]
    return local


# --------------------------------------------------------------------------- кодирование

def _f32(v):
    return struct.unpack("<f", struct.pack("<f", v))[0]


def encode_values(values, bits):
    """offset, scale, знаки, индексы для одного кадра — как в клипах игры."""
    mx = MAX12 if bits == 12 else MAX10
    lo, hi = min(values), max(values)
    offset = _f32((lo + hi) / 2)
    scale = _f32(max((hi - lo) / 2, MIN_SCALE))
    flags, idx = 0, []
    for i, v in enumerate(values):
        d = v - offset
        if d < 0:
            flags |= 1 << i
        idx.append(min(mx, int(round(abs(d) / scale * mx))))
    return offset, scale, flags, idx


def decode_values(offset, scale, flags, idx, bits):
    mx = MAX12 if bits == 12 else MAX10
    return [offset + (-1 if flags >> i & 1 else 1) * scale * v / mx for i, v in enumerate(idx)]


def frame_bytes(kind, flags, idx, tick=0):
    if kind == ROT:
        return struct.pack("<HH4H", tick, flags, *idx)
    packed = idx[0] | (idx[1] << 10) | (idx[2] << 20)
    return struct.pack("<HHI", tick, flags, packed)


# --------------------------------------------------------------------------- чтение и запись клипа

def read_clip(data):
    """Разбирает клип: преамбула, заголовок S3Clip, каналы с раскодированными значениями."""
    if struct.unpack_from("<I", data, 0)[0] != CLIP_VERSION:
        raise ValueError("ожидалась версия клипа %d" % CLIP_VERSION)
    base = data.find(S3CLIP_MAGIC)
    if base < 4:
        raise ValueError("нет блока S3Clip")
    size = struct.unpack_from("<I", data, base - 4)[0]
    if base + size != len(data):
        raise ValueError("размер блока S3Clip не сходится")
    hdr = struct.unpack_from("<8sIIfHHIIIIII", data, base)
    (_, version, flags, tick_len, ticks, _pad, count, palette, ch_off, pal_off, name_off, src_off) = hdr
    channels = []
    for k in range(count):
        d, h, off, scale, frames, typ, sub = struct.unpack_from("<IIffHBB", data, base + ch_off + 20 * k)
        if frames != 1:
            raise ValueError("канал %d: кадров %d, поддерживается 1" % (k, frames))
        tick, fl = struct.unpack_from("<HH", data, base + d)
        if (sub, typ) == ROT:
            idx = list(struct.unpack_from("<4H", data, base + d + 4))
            vals = decode_values(off, scale, fl, idx, 12)
        elif (sub, typ) == POS:
            u = struct.unpack_from("<I", data, base + d + 4)[0]
            idx = [(u >> (10 * i)) & MAX10 for i in range(3)]
            vals = decode_values(off, scale, fl, idx, 10)
        else:
            raise ValueError("канал %d: тип %d/%d не поддерживается" % (k, sub, typ))
        channels.append({"fnv32": h, "kind": (sub, typ), "offset": off, "scale": scale, "values": vals})
    names = data[base + name_off:base + pal_off].split(b"\0")
    return {"preamble": data[:base - 4], "s3_version": version, "s3_flags": flags, "tick": tick_len,
            "ticks": ticks, "channels": channels, "clip_name": names[0].decode(),
            "source_name": names[1].decode() if len(names) > 1 else ""}


def build_s3clip(clip_name, source_name, channels, ticks, tick_len=1 / 30, version=2, flags=0):
    """channels: [(fnv32, kind, values)] — один кадр на канал."""
    count = len(channels)
    ch_off = 48
    name_off = ch_off + 20 * count
    names = clip_name.encode() + b"\0" + source_name.encode() + b"\0"
    data_off = name_off + len(names)
    table, body = bytearray(), bytearray()
    for fnv, kind, values in channels:
        bits = 12 if kind == ROT else 10
        off, scale, fl, idx = encode_values(values, bits)
        table += struct.pack("<IIffHBB", data_off + len(body), fnv, off, scale, 1, kind[1], kind[0])
        body += frame_bytes(kind, fl, idx)
    header = struct.pack("<8sIIfHHIIIIII", S3CLIP_MAGIC, version, flags, tick_len, ticks, 0, count, 0,
                         ch_off, data_off, name_off, name_off + len(clip_name) + 1)
    return header + bytes(table) + names + bytes(body)


def write_clip(template, channels, clip_name=None, source_name=None):
    """Новый клип по шаблону: преамбула (IK, слоты, длительность) шаблона, каналы — свои."""
    t = read_clip(template)
    name = clip_name or t["clip_name"]
    pre = t["preamble"]
    if clip_name and clip_name != t["clip_name"]:
        pre = _rename_preamble(pre, t["clip_name"], clip_name)
    s3 = build_s3clip(name, source_name if source_name is not None else t["source_name"], channels,
                      t["ticks"], t["tick"], t["s3_version"], t["s3_flags"])
    return pre + struct.pack("<I", len(s3)) + s3


def _rename_preamble(pre, old, new):
    # Имя клипа в преамбуле: u32 длина + байты, сразу после 3 хешей (смещение 56).
    n = struct.unpack_from("<I", pre, 56)[0]
    if pre[60:60 + n].decode() != old:
        raise ValueError("не нашёл имя клипа в преамбуле шаблона")
    return pre[:56] + struct.pack("<I", len(new)) + new.encode() + pre[60 + n:]


def pose_channels(rig, pose_json, template, mirror=True):
    """Каналы позы в составе и порядке шаблона: те же кости и подтипы."""
    by_hash = {info["fnv32"]: name for name, info in rig.items()}
    local = local_transforms(rig, pose_world(rig, pose_json), mirror)
    out, missing = [], []
    for ch in read_clip(template)["channels"]:
        name = by_hash.get(ch["fnv32"])
        if name is None or name not in local:
            missing.append("0x%08X" % ch["fnv32"])
            out.append((ch["fnv32"], ch["kind"], ch["values"]))
            continue
        xf = local[name]
        if ch["kind"] == ROT:
            q = xf.quat()
            ref = ch["values"]  # знак кватерниона — как в шаблоне, без скачков
            if sum(a * b for a, b in zip(q, ref)) < 0:
                q = tuple(-v for v in q)
            out.append((ch["fnv32"], ROT, list(q)))
        else:
            out.append((ch["fnv32"], POS, list(xf.t)))
    return out, missing


def clip_joints(rig_path, clip, mirror=True):
    """Обратная сборка: суставы скелета по каналам клипа, в CAS-виде (как в Poseform).

    Кости без каналов — в покое относительно родителя (rest_local); b__ROOT__ — в покое.
    Возвращает {имя: (x, y, z)} в осях игры.
    """
    data = json.load(open(rig_path, encoding="utf-8"))
    info = read_clip(clip)
    rot = {c["fnv32"]: c["values"] for c in info["channels"] if c["kind"] == ROT}
    pos = {c["fnv32"]: c["values"] for c in info["channels"] if c["kind"] == POS}
    bones = {b["name"]: b for b in data["bones"]}
    world = {}

    def solve(name):
        if name in world:
            return world[name]
        b = bones[name]
        h = int(b["fnv32"], 16)
        rl = b["rest_local"]
        local = Xf.from_qt(rot.get(h, rl["rotation_xyzw"]), pos.get(h, rl["translation"]))
        if b["parent"] is None:
            w = Xf.from_qt(b["rest_world_game"]["rotation_xyzw"], b["rest_world_game"]["translation"])
        else:
            w = solve(b["parent"]) @ local
        world[name] = w
        return w

    out = {}
    for name in bones:
        solve(name)
    for name in bones:
        src = mirror_name(name) if mirror and mirror_name(name) in bones else name
        t = world[src].t
        out[name] = (-t[0], t[1], t[2]) if mirror else t
    return out


def default_data_dir():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data")
