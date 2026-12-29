"""Читает позу рига Sims 4 из .blend и пишет JSON в формате Poseform.

Запуск:
  blender -b --factory-startup --disable-autoexec file.blend --python blender_pose.py -- --out pose.json
"""
import json
import math
import os
import sys

import bpy
from mathutils import Matrix, Quaternion, Vector

REST_REFERENCE = {
    "ROOT": (0.0, 0.0, 0.0),
    "Head": (0.0, 1.674, -0.0033),
    "R_Hand": (-0.5902, 1.0943, -0.0204),
    "L_Hand": (0.5902, 1.0943, -0.0204),
    "L_Toe": (0.1031, 0.0005, 0.1057),
    "R_Toe": (-0.1031, 0.0005, 0.1058),
    "Pelvis": (0.0, 1.1232, 0.0),
}
NEEDED = ("ROOT_bind", "Pelvis", "Head", "L_Hand", "R_Hand")


def log(msg):
    print("[poseform_blend] " + msg, flush=True)


def fail(msg):
    log("ошибка: " + msg)
    sys.exit(1)


def sims_name(name):
    return "b__" + name + "__"


def find_bone(arm, name):
    bones = arm.data.bones
    for candidate in (sims_name(name), "b__" + name, name):
        if candidate in bones:
            return bones[candidate]
    return None


def short_name(bone_name):
    if bone_name.startswith("b__"):
        bone_name = bone_name[3:]
        if bone_name.endswith("__"):
            bone_name = bone_name[:-2]
    return bone_name


def _kabsch(src, dst):
    h = [[0.0] * 3 for _ in range(3)]
    for s, d in zip(src, dst):
        for i in range(3):
            for j in range(3):
                h[i][j] += s[i] * d[j]
    r = Matrix(h).transposed()
    if abs(r.determinant()) < 1e-12:
        raise ValueError("точки вырождены")
    for _ in range(60):
        r = (r + r.inverted().transposed()) * 0.5
    if r.determinant() < 0:
        raise ValueError("зеркальное соответствие осей")
    return r


def axis_matrix(arm):
    """Поворот из осей Poseform (Y вверх, Z вперёд) в пространство арматуры."""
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
    snapped = Matrix([[round(v) if abs(v - round(v)) < 0.02 else v for v in row] for row in rot])
    if abs(snapped.determinant() - 1) < 1e-6:
        rot = snapped
    err = max(((rot @ s) * scale - d).length for s, d in zip(src, dst))
    return rot, scale, err


def find_armature(name=None):
    if name:
        obj = bpy.data.objects.get(name)
        if obj is None or obj.type != "ARMATURE":
            fail("арматура '%s' не найдена" % name)
        return obj
    arms = [o for o in bpy.data.objects if o.type == "ARMATURE" and find_bone(o, "Head")]
    if not arms:
        fail("в файле нет арматуры рига Sims 4")
    active = bpy.context.view_layer.objects.active
    if active in arms:
        return active
    if len(arms) > 1:
        log("арматур несколько, беру '%s'; другую задайте armature" % arms[0].name)
    return arms[0]


def hierarchy(arm):
    order = []

    def walk(bone):
        order.append(bone)
        for child in bone.children:
            walk(child)

    for bone in arm.data.bones:
        if bone.parent is None:
            walk(bone)
    return order


def choose_action(arm, name):
    actions = list(bpy.data.actions)
    if name:
        action = bpy.data.actions.get(name)
        if action is None:
            known = ", ".join(a.name for a in actions) or "нет"
            fail("нет Action '%s'. Есть: %s" % (name, known))
        return action
    current = arm.animation_data.action if arm.animation_data else None
    if current:
        return current
    if len(actions) == 1:
        return actions[0]
    return None


def xyzw(q):
    q = q.normalized()
    if q.w < 0:
        q = -q
    return [q.x, q.y, q.z, q.w]


def extract(arm, action, frame):
    if arm.animation_data is None:
        arm.animation_data_create()
    if action is not None:
        arm.animation_data.action = action
    scene = bpy.context.scene
    if frame is None:
        frame = scene.frame_current
    scene.frame_set(int(frame))
    bpy.context.view_layer.update()

    rot, scale, axis_err = axis_matrix(arm)
    rot_inv = rot.transposed()
    root = find_bone(arm, "ROOT")
    root_head = root.head_local.copy() if root else Vector()

    bones, rotations = [], {}
    index = {}
    for bone in hierarchy(arm):
        name = short_name(bone.name)
        pb = arm.pose.bones.get(bone.name)
        if pb is None:
            continue
        # Poseform хранит абсолютный поворот в системе покоя с единичными осями костей.
        posed = pb.matrix.to_quaternion()
        rest = bone.matrix_local.to_quaternion()
        delta = posed @ rest.inverted()
        game = (rot_inv @ delta.to_matrix() @ rot).to_quaternion()
        head = pb.matrix.to_translation()
        pos = rot_inv @ ((head - root_head) / scale)
        rest_head = bone.head_local
        rest_pos = rot_inv @ ((rest_head - root_head) / scale)
        parent = index.get(bone.parent.name) if bone.parent else None
        index[bone.name] = len(bones)
        rotation = xyzw(game)
        bones.append({
            "name": name, "parent": parent,
            "position": [pos.x, pos.y, pos.z],
            "rest": [rest_pos.x, rest_pos.y, rest_pos.z],
            "rotation": rotation,
        })
        rotations[name] = rotation

    for need in NEEDED:
        if need not in rotations:
            fail("в позе нет кости %s — это не риг Sims 4" % need)

    # Пол ставит студия: сдвигаем так, чтобы самая низкая из стоп и носков была у нуля по высоте, как после solve.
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
            "armature": arm.name,
            "action": action.name if action else None,
            "frame": int(frame),
            "bones": len(bones),
            "axes_fit_error_cm": round(axis_err / scale * 100, 3),
            "scale": round(scale, 5),
            "actions": [a.name for a in bpy.data.actions],
            "pose_flipped": bool(bpy.context.scene.get("pose_flipped")),
        },
    }


def main(argv):
    import argparse
    p = argparse.ArgumentParser(prog="blender_pose.py")
    p.add_argument("--out", required=True)
    p.add_argument("--action")
    p.add_argument("--frame", type=int)
    p.add_argument("--armature")
    args = p.parse_args(argv)

    arm = find_armature(args.armature)
    action = choose_action(arm, args.action)
    data = extract(arm, action, args.frame)
    report = data.pop("report")
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    log(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    if "--" not in sys.argv:
        fail("скрипт запускается из Blender: blender file.blend --python blender_pose.py -- --out pose.json")
    try:
        main(sys.argv[sys.argv.index("--") + 1:])
    except SystemExit:
        raise
    except Exception as exc:
        fail(str(exc))
