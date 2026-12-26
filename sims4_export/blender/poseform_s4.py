"""Poseform → Sims 4: переносит позу из JSON Poseform на риг Sims 4 в Blender.

Подходит для рига Sims 4 Animation Tools (S4AT) и для рига, импортированного
из .dae: кости называются b__Имя__, оси рига определяются сами.

Использование:
  * Аддон: Edit → Preferences → Add-ons → Install… → этот файл.
    Затем File → Import → Poseform pose (.json): поза ложится на активную арматуру.
  * Командная строка (без интерфейса):
      blender rig.blend -b --python poseform_s4.py -- \
          --pose pose1.json [--pose pose2.json …] [--save out.blend] [--report report.json]

Каждая поза становится отдельным Action с ключами на кадрах --frames (по умолчанию 0 и 1).
Clip из Action затем экспортируется через S4AT, как обычно.
"""

bl_info = {
    "name": "Poseform pose for Sims 4 rig",
    "author": "Mod Forge",
    "version": (1, 0, 0),
    "blender": (2, 93, 0),
    "location": "File > Import > Poseform pose (.json)",
    "description": "Ставит позу из Poseform на риг Sims 4 (S4AT или .dae)",
    "category": "Animation",
}

import json
import math
import os
import sys

import bpy
from mathutils import Matrix, Quaternion, Vector

VERSION = "1.0.0"

# Положения костей рига Sims 4 в позе покоя, в осях игры (Y вверх, Z вперёд).
# Одинаковы для мужского и женского взрослого рига; по ним находятся оси арматуры.
REST_REFERENCE = {
    "ROOT": (0.0, 0.0, 0.0),
    "Head": (0.0, 1.674, -0.0033),
    "L_Hand": (0.5902, 1.0943, -0.0204),
    "R_Hand": (-0.5902, 1.0943, -0.0204),
    "L_Toe": (0.1031, 0.0005, 0.1057),
    "R_Toe": (-0.1031, 0.0005, 0.1058),
    "Pelvis": (0.0, 1.1232, 0.0),
}

# Кости, которым ставится и перемещение: остальные следуют за родителем,
# чтобы поза не растягивала риг с другими пропорциями. b__ROOT__ — точка Сима
# в мире, она остаётся на месте; высоту и сдвиг тела даёт b__ROOT_bind__.
DEFAULT_TRANSLATE = ("ROOT_bind",)


def log(msg):
    print("[poseform_s4] " + msg)


def sims_name(name):
    return "b__" + name + "__"


def find_bone(arm, name):
    bones = arm.data.bones
    for candidate in (sims_name(name), "b__" + name, name):
        if candidate in bones:
            return bones[candidate]
    return None


# --------------------------------------------------------------------------- оси

def _kabsch(src, dst):
    """Поворот R, при котором R @ src ≈ dst (точки уже центрированы)."""
    h = [[0.0] * 3 for _ in range(3)]
    for s, d in zip(src, dst):
        for i in range(3):
            for j in range(3):
                h[i][j] += s[i] * d[j]
    h = Matrix(h)
    # SVD через полярное разложение: итерации Ньютона для ортогональной части.
    r = h.transposed()
    if abs(r.determinant()) < 1e-12:
        raise ValueError("точки вырождены")
    for _ in range(60):
        r = (r + r.inverted().transposed()) * 0.5
    if r.determinant() < 0:
        raise ValueError("зеркальное соответствие осей")
    return r


def axis_matrix(arm):
    """Матрица 3×3 из осей игры (Y вверх) в пространство арматуры.

    Ищется по положениям нескольких костей в покое. Возвращает (матрица, масштаб, ошибка в м).
    """
    pairs = []
    for name, ref in REST_REFERENCE.items():
        bone = find_bone(arm, name)
        if bone is not None:
            pairs.append((Vector(ref), bone.head_local.copy()))
    if len(pairs) < 4:
        raise RuntimeError("в арматуре нет костей рига Sims 4 (b__Head__, b__L_Hand__ …)")
    cs = sum((p[0] for p in pairs), Vector()) / len(pairs)
    cd = sum((p[1] for p in pairs), Vector()) / len(pairs)
    src = [p[0] - cs for p in pairs]
    dst = [p[1] - cd for p in pairs]
    scale = math.sqrt(sum(d.length_squared for d in dst) / sum(s.length_squared for s in src))
    rot = _kabsch(src, [d / scale for d in dst])
    # Округляем до точного поворота на 90°, если он близок: так нет накопления шума.
    snapped = Matrix([[round(v) if abs(v - round(v)) < 0.02 else v for v in row] for row in rot])
    if abs(snapped.determinant() - 1) < 1e-6:
        rot = snapped
    err = max(((rot @ s) * scale - d).length for s, d in zip(src, dst))
    return rot, scale, err


# --------------------------------------------------------------------------- поза

def load_pose(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    bones = data.get("bones")
    if not isinstance(bones, list) or not bones:
        raise ValueError(path + ": нет списка bones — это не JSON Poseform (get_state/export json)")
    axes = data.get("axes", "Y up, Z forward")
    if axes != "Y up, Z forward":
        log("предупреждение: оси в файле '%s', ожидались 'Y up, Z forward'" % axes)
    out = {}
    for b in bones:
        x, y, z, w = b["rotation"]
        out[b["name"]] = (Vector(b["position"]), Quaternion((w, x, y, z)).normalized())
    return out


def hierarchy(arm):
    """Кости арматуры от корня к листьям."""
    order = []

    def walk(bone):
        order.append(bone)
        for child in bone.children:
            walk(child)

    for bone in arm.data.bones:
        if bone.parent is None:
            walk(bone)
    return order


def short_name(bone_name):
    """b__L_Hand__ → L_Hand; слоты в риге без хвоста: b__L_Prop_slot → L_Prop_slot."""
    if bone_name.startswith("b__"):
        bone_name = bone_name[3:]
        if bone_name.endswith("__"):
            bone_name = bone_name[:-2]
    return bone_name


# Кость, которая в файле стоит дальше этого от места, куда её ставит родитель, тоже
# получает перемещение (мимика Poseform двигает брови и уголки рта).
AUTO_TRANSLATE_M = 0.001


def solve_basis(arm, pose, translate=DEFAULT_TRANSLATE, auto_translate=True):
    """Считает matrix_basis каждой кости. Возвращает (basis по имени, отчёт)."""
    rot, scale, axis_err = axis_matrix(arm)
    rot4 = rot.to_4x4()
    rot_inv = rot.transposed()
    root = find_bone(arm, "ROOT")
    root_head = root.head_local.copy() if root else Vector()

    # Poseform ставит модель на пол и сдвигает все точки; отсчитываем от его ROOT.
    origin = pose["ROOT"][0] if "ROOT" in pose else Vector()

    def to_arm(p):  # точка из осей игры в пространство арматуры
        return rot @ ((p - origin) * scale) + root_head

    pose_mats, basis, used, missing, moved_bones = {}, {}, 0, [], []
    for bone in hierarchy(arm):
        name = short_name(bone.name)
        rest = bone.matrix_local
        parent = bone.parent
        if parent is not None:
            follow = pose_mats[parent.name] @ parent.matrix_local.inverted() @ rest
        else:
            follow = rest.copy()
        if name in pose:
            pos, q = pose[name]
            delta = (rot4 @ q.to_matrix().to_4x4() @ rot_inv.to_4x4())
            mat = delta @ rest.to_3x3().to_4x4()
            target = to_arm(pos)
            moved = (target - follow.to_translation()).length > AUTO_TRANSLATE_M * scale
            if name in translate or (auto_translate and parent is not None and moved):
                head = target
                moved_bones.append(bone.name)
            else:
                head = follow.to_translation()
            mat.translation = head
            used += 1
        else:
            mat = follow
            missing.append(bone.name)
        pose_mats[bone.name] = mat
        basis[bone.name] = follow.inverted() @ mat if parent is not None else rest.inverted() @ mat

    # Проверка: где оказались суставы относительно файла.
    errors = {}
    for bone in arm.data.bones:
        name = short_name(bone.name)
        if name in pose:
            errors[name] = (pose_mats[bone.name].to_translation() - to_arm(pose[name][0])).length / scale
    worst = sorted(errors.items(), key=lambda kv: -kv[1])[:5]
    report = {
        "axes_fit_error_cm": round(axis_err / scale * 100, 3),
        "scale": round(scale, 5),
        "bones_posed": used,
        "bones_without_data": len(missing),
        "bones_translated": len(moved_bones),
        "joint_error_cm_mean": round(sum(errors.values()) / max(1, len(errors)) * 100, 3),
        "joint_error_cm_max": round(max(errors.values(), default=0) * 100, 3),
        "worst_joints_cm": {k: round(v * 100, 2) for k, v in worst},
    }
    return basis, report


def apply_pose(arm, pose_path, action_name=None, frames=(0, 1), translate=DEFAULT_TRANSLATE,
               auto_translate=True):
    """Ставит позу из файла на арматуру и записывает её в новый Action."""
    if arm is None or arm.type != "ARMATURE":
        raise RuntimeError("нужна арматура рига Sims 4")
    pose = load_pose(pose_path)
    basis, report = solve_basis(arm, pose, translate=translate, auto_translate=auto_translate)

    name = action_name or os.path.splitext(os.path.basename(pose_path))[0]
    action = bpy.data.actions.new(name)
    action.use_fake_user = True
    if arm.animation_data is None:
        arm.animation_data_create()
    arm.animation_data.action = action

    for pb in arm.pose.bones:
        m = basis.get(pb.name)
        if m is None:
            continue
        pb.rotation_mode = "QUATERNION"
        loc, q, _ = m.decompose()
        pb.location = loc
        pb.rotation_quaternion = q
        pb.scale = (1, 1, 1)
        for f in frames:
            pb.keyframe_insert("location", frame=f, group=pb.name)
            pb.keyframe_insert("rotation_quaternion", frame=f, group=pb.name)

    scene = bpy.context.scene
    scene.frame_start, scene.frame_end = min(frames), max(frames)
    scene.frame_set(min(frames))
    report.update({"file": os.path.abspath(pose_path), "action": action.name, "frames": list(frames)})
    log("%s → Action '%s': костей %d (со сдвигом %d), ошибка суставов в среднем %.2f см, максимум %.2f см"
        % (os.path.basename(pose_path), action.name, report["bones_posed"], report["bones_translated"],
           report["joint_error_cm_mean"], report["joint_error_cm_max"]))
    if report["axes_fit_error_cm"] > 2:
        log("предупреждение: риг заметно отличается от взрослого рига Sims 4 (%.1f см)"
            % report["axes_fit_error_cm"])
    return action, report


def find_armature(name=None):
    if name:
        obj = bpy.data.objects.get(name)
        if obj is None or obj.type != "ARMATURE":
            raise RuntimeError("арматура '%s' не найдена" % name)
        return obj
    active = bpy.context.view_layer.objects.active
    if active is not None and active.type == "ARMATURE":
        return active
    arms = [o for o in bpy.data.objects if o.type == "ARMATURE" and find_bone(o, "Head")]
    if not arms:
        raise RuntimeError("в сцене нет арматуры рига Sims 4")
    if len(arms) > 1:
        log("арматур несколько, беру '%s'; другую задайте --armature" % arms[0].name)
    return arms[0]


# --------------------------------------------------------------------------- интерфейс

try:
    from bpy_extras.io_utils import ImportHelper
    from bpy.props import StringProperty, IntProperty, CollectionProperty
    from bpy.types import Operator, OperatorFileListElement
except ImportError:  # pragma: no cover
    ImportHelper = object
    Operator = object


class POSEFORM_OT_import_pose(Operator, ImportHelper):
    """Поставить позу из Poseform на активную арматуру Sims 4"""
    bl_idname = "poseform.import_pose"
    bl_label = "Poseform pose (.json)"
    bl_options = {"REGISTER", "UNDO"}

    filename_ext = ".json"
    filter_glob: StringProperty(default="*.json", options={"HIDDEN"})
    files: CollectionProperty(type=OperatorFileListElement, options={"HIDDEN", "SKIP_SAVE"})
    directory: StringProperty(subtype="DIR_PATH")
    frame_start: IntProperty(name="Первый кадр", default=0)
    frame_end: IntProperty(name="Последний кадр", default=1)

    def execute(self, context):
        try:
            arm = find_armature()
            paths = [os.path.join(self.directory, f.name) for f in self.files] or [self.filepath]
            frames = sorted({self.frame_start, self.frame_end})
            for path in paths:
                _, report = apply_pose(arm, path, frames=frames)
                self.report({"INFO"}, "%s: ошибка суставов до %.2f см"
                            % (os.path.basename(path), report["joint_error_cm_max"]))
        except Exception as exc:  # показываем пользователю, а не падаем
            self.report({"ERROR"}, str(exc))
            return {"CANCELLED"}
        return {"FINISHED"}


def menu_import(self, context):
    self.layout.operator(POSEFORM_OT_import_pose.bl_idname, text="Poseform pose (.json)")


def register():
    bpy.utils.register_class(POSEFORM_OT_import_pose)
    bpy.types.TOPBAR_MT_file_import.append(menu_import)


def unregister():
    bpy.types.TOPBAR_MT_file_import.remove(menu_import)
    bpy.utils.unregister_class(POSEFORM_OT_import_pose)


# --------------------------------------------------------------------------- CLI

def _cli(argv):
    import argparse
    p = argparse.ArgumentParser(prog="poseform_s4.py", description=__doc__.split("\n")[0])
    p.add_argument("--pose", action="append", required=True, help="JSON из Poseform; можно несколько")
    p.add_argument("--name", action="append", help="Имя Action для каждой позы (по умолчанию имя файла)")
    p.add_argument("--rig", help="Открыть этот .blend или импортировать .dae перед работой")
    p.add_argument("--armature", help="Имя объекта арматуры")
    p.add_argument("--frames", default="0,1", help="Кадры с ключами, через запятую")
    p.add_argument("--translate", default=",".join(DEFAULT_TRANSLATE),
                   help="Кости, которым ставится перемещение (через запятую)")
    p.add_argument("--rotation-only", action="store_true",
                   help="Не двигать кости, кроме --translate (мимика бровей и рта пропадёт)")
    p.add_argument("--save", help="Сохранить .blend")
    p.add_argument("--report", help="Сохранить отчёт .json")
    args = p.parse_args(argv)

    if args.rig:
        if args.rig.lower().endswith(".dae"):
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.wm.collada_import(filepath=args.rig)
        else:
            bpy.ops.wm.open_mainfile(filepath=args.rig)
    arm = find_armature(args.armature)
    frames = [int(x) for x in args.frames.split(",") if x.strip()]
    translate = tuple(x.strip() for x in args.translate.split(",") if x.strip())
    names = args.name or []
    reports = []
    for i, path in enumerate(args.pose):
        _, rep = apply_pose(arm, path, names[i] if i < len(names) else None, frames, translate,
                            auto_translate=not args.rotation_only)
        reports.append(rep)
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            json.dump({"version": VERSION, "armature": arm.name, "poses": reports}, f, ensure_ascii=False, indent=2)
        log("отчёт: " + args.report)
    if args.save:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(args.save))
        log("сохранено: " + args.save)


if __name__ == "__main__":
    if "--" in sys.argv:
        try:
            _cli(sys.argv[sys.argv.index("--") + 1:])
        except Exception as exc:
            log("ошибка: %s" % exc)
            sys.exit(1)
    else:
        register()
