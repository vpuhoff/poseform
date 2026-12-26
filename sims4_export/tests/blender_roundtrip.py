"""Проверка poseform_s4.py в Blender на настоящем риге Sims 4 из .dae.

blender -b --factory-startup --python blender_roundtrip.py -- <rig.dae> <out_dir> <pose.json> [pose.json …]

Для каждой позы: риг как есть (Y вверх) и риг с применённым поворотом (Z вверх, как в
обычных .blend). Пишет отчёт и рендер спереди/сбоку; код выхода 1, если суставы
разошлись с JSON больше чем на 0.5 см.
"""
import json
import math
import os
import sys

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "blender"))
import poseform_s4  # noqa: E402

LIMIT_CM = 0.5


def load_rig(dae, z_up):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.collada_import(filepath=dae)
    arm = [o for o in bpy.data.objects if o.type == "ARMATURE"][0]
    if z_up:
        for o in bpy.data.objects:
            o.select_set(o == arm)
        bpy.context.view_layer.objects.active = arm
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)
        # Сетки остаются привязаны модификатором Armature; их поворот применяем тоже.
        for o in bpy.data.objects:
            if o.type == "MESH":
                for x in bpy.data.objects:
                    x.select_set(x == o)
                bpy.context.view_layer.objects.active = o
                bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)
    bpy.context.view_layer.objects.active = arm
    return arm


def world_error(arm, pose_path):
    """Независимая проверка: мировые координаты суставов после depsgraph против JSON."""
    bpy.context.view_layer.update()
    data = json.load(open(pose_path))
    pts = {b["name"]: Vector(b["position"]) for b in data["bones"]}
    origin = pts.get("ROOT", Vector())
    rot, scale, _ = poseform_s4.axis_matrix(arm)
    root_head = arm.data.bones["b__ROOT__"].head_local
    worst, total, n = ("", 0.0), 0.0, 0
    for pb in arm.pose.bones:
        name = poseform_s4.short_name(pb.name)
        if name not in pts:
            continue
        expect = rot @ ((pts[name] - origin) * scale) + root_head
        err = (pb.head - expect).length / scale * 100
        total += err
        n += 1
        if err > worst[1]:
            worst = (name, err)
    return total / n, worst


def render(arm, path, yaw_deg):
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x, scene.render.resolution_y = 360, 640
    scene.display.shading.light = "STUDIO"
    scene.display.shading.color_type = "MATERIAL"
    # Камера смотрит на Сима спереди (по осям рига) с поворотом yaw вокруг вертикали.
    rot, scale, _ = poseform_s4.axis_matrix(arm)
    up = arm.matrix_world.to_3x3() @ (rot @ Vector((0, 1, 0)))
    fwd = arm.matrix_world.to_3x3() @ (rot @ Vector((0, 0, 1)))
    center = arm.matrix_world @ (rot @ Vector((0, 0.93, 0)) * scale)
    a = math.radians(yaw_deg)
    side = fwd.cross(up)
    direction = (fwd * math.cos(a) - side * math.sin(a)).normalized()
    cam_data = bpy.data.cameras.new("cam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = 2.1 * scale
    cam = bpy.data.objects.new("cam", cam_data)
    scene.collection.objects.link(cam)
    cam.location = center + direction * 5 * scale
    look = (center - cam.location)
    # Камера: локальная −Z смотрит на Сима, локальная Y — вверх по оси рига.
    z = -look.normalized()
    x = up.cross(z).normalized()
    y = z.cross(x)
    from mathutils import Matrix
    cam.matrix_world = Matrix((
        (x.x, y.x, z.x, cam.location.x),
        (x.y, y.y, z.y, cam.location.y),
        (x.z, y.z, z.z, cam.location.z),
        (0, 0, 0, 1)))
    scene.camera = cam
    scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    bpy.data.objects.remove(cam)


def main(argv):
    dae, out_dir, poses = argv[0], argv[1], argv[2:]
    os.makedirs(out_dir, exist_ok=True)
    results, ok = [], True
    for z_up in (False, True):
        for pose in poses:
            arm = load_rig(dae, z_up)
            _, rep = poseform_s4.apply_pose(arm, pose)
            mean, worst = world_error(arm, pose)
            tag = "%s_%s" % (os.path.splitext(os.path.basename(pose))[0], "zup" if z_up else "yup")
            rep.update({"rig": "Z up" if z_up else "Y up", "depsgraph_error_cm_mean": round(mean, 3),
                        "depsgraph_worst": [worst[0], round(worst[1], 3)]})
            results.append(rep)
            print("RESULT %s: среднее %.3f см, худший %s %.3f см" % (tag, mean, worst[0], worst[1]))
            if worst[1] > LIMIT_CM:
                ok = False
            for yaw in (0, 90):
                render(arm, os.path.join(out_dir, "%s_%03d.png" % (tag, yaw)), yaw)
    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print("ALL OK" if ok else "FAILED")
    sys.exit(0 if ok else 1)


main(sys.argv[sys.argv.index("--") + 1:])
