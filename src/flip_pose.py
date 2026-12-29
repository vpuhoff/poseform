"""Отражает текущую позу арматуры слева направо. Повторный запуск возвращает исходную позу.

blender -b --disable-autoexec --python flip_pose.py -- <поза.blend> [выход.blend]
Без второго пути файл перезаписывается. Ключи анимации снимаются: иначе кадр вернёт старую позу.
В сцене остаётся метка pose_flipped: пока она истинна, поза показана как в CAS, и перед выгрузкой в package её нужно отразить ещё раз.
"""
import json
import sys
from pathlib import Path

import bpy
from mathutils import Matrix


def log(msg):
    print("[poseform_flip] " + msg, flush=True)


def fail(msg):
    log("ошибка: " + msg)
    sys.exit(1)


def find_bone(arm, name):
    bones = arm.data.bones
    for candidate in ("b__" + name + "__", "b__" + name, name):
        if candidate in bones:
            return bones[candidate]
    return None


def find_armature(name=None):
    if name:
        obj = bpy.data.objects.get(name)
        if obj is None or obj.type != "ARMATURE":
            fail("арматура '%s' не найдена" % name)
        return obj
    named = bpy.data.objects.get("rig")
    if named is not None and named.type == "ARMATURE":
        return named
    arms = [o for o in bpy.data.objects if o.type == "ARMATURE" and find_bone(o, "Head")]
    if not arms:
        fail("в файле нет арматуры рига Sims 4")
    active = bpy.context.view_layer.objects.active
    if active in arms:
        return active
    if len(arms) > 1:
        log("арматур несколько, беру '%s'; другую задайте armature" % arms[0].name)
    return arms[0]


def twin(name):
    if "_L_" in name:
        return name.replace("_L_", "_R_", 1)
    if "_R_" in name:
        return name.replace("_R_", "_L_", 1)
    if name.startswith("L_"):
        return "R_" + name[2:]
    if name.startswith("R_"):
        return "L_" + name[2:]
    return name


def flip(arm):
    # Кадр заново ставит ключевую позу и отменил бы ручное отражение.
    arm.animation_data_clear()
    bpy.context.view_layer.update()

    S = Matrix.Diagonal((-1.0, 1.0, 1.0, 1.0))
    posed = {pb.name: pb.matrix.copy() for pb in arm.pose.bones}
    rest = {b.name: b.matrix_local.copy() for b in arm.data.bones}
    for bone in arm.data.bones:
        other = twin(bone.name)
        if other not in posed:
            other = bone.name
        delta = posed[other] @ rest[other].inverted()
        arm.pose.bones[bone.name].matrix = (S @ delta @ S) @ rest[bone.name]
        bpy.context.view_layer.update()

    frame = bpy.context.scene.frame_current
    arm.animation_data_create().action = bpy.data.actions.new("flipped_pose")
    for bone in arm.pose.bones:
        bone.keyframe_insert("location", frame=frame)
        bone.keyframe_insert("rotation_quaternion", frame=frame)
        bone.keyframe_insert("scale", frame=frame)


def main(argv):
    import argparse
    p = argparse.ArgumentParser(prog="flip_pose.py")
    p.add_argument("src")
    p.add_argument("out", nargs="?")
    p.add_argument("--armature")
    args = p.parse_args(argv)

    src = Path(args.src).resolve()
    out = Path(args.out).resolve() if args.out else src
    if not src.is_file():
        fail("нет файла: %s" % src)
    if Path(bpy.data.filepath).resolve() != src:
        bpy.ops.wm.open_mainfile(filepath=str(src))

    arm = find_armature(args.armature)
    flip(arm)

    left = arm.pose.bones.get("b__L_Hand__") or arm.pose.bones.get("L_Hand")
    right = arm.pose.bones.get("b__R_Hand__") or arm.pose.bones.get("R_Hand")
    scene = bpy.context.scene
    scene["pose_flipped"] = not bool(scene.get("pose_flipped"))
    report = {
        "armature": arm.name,
        "pose_flipped": bool(scene["pose_flipped"]),
        "saved": str(out),
    }
    if left and right:
        report["L_Hand"] = [round(v, 4) for v in left.head]
        report["R_Hand"] = [round(v, 4) for v in right.head]
        print("FLIP L", tuple(report["L_Hand"]), "R", tuple(report["R_Hand"]))
    print("FLIP pose_flipped", report["pose_flipped"])
    bpy.ops.wm.save_as_mainfile(filepath=str(out))
    print("FLIP saved", out)
    log(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    if "--" not in sys.argv:
        fail("скрипт запускается из Blender: blender file.blend --python flip_pose.py -- file.blend [выход.blend]")
    try:
        main(sys.argv[sys.argv.index("--") + 1:])
    except SystemExit:
        raise
    except Exception as exc:
        fail(str(exc))
