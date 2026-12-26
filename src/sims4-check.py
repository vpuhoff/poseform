"""Compares the joints in a finished .package or .clip with the pose it was made from. Prints JSON.

python3 sims4-check.py <result> <pose.json> <1 if mirrored, else 0>
"""
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
EXPORT = os.path.join(HERE, "..", "sims4_export")
sys.path.insert(0, os.path.join(EXPORT, "tools"))
import dbpf  # noqa: E402
import s4clip  # noqa: E402

CLIP = 0x6B20C4F3
BODY = ("Spine", "Neck", "Head", "Clavicle", "UpperArm", "Forearm", "Hand__", "Thumb", "Index", "Mid0__", "Mid1__", "Mid2__",
        "Ring", "Pinky", "Pelvis", "Thigh__", "Calf__", "Foot", "Toe")

path, pose, mirror = sys.argv[1:4]
if path.lower().endswith(".package"):
    clip = next(r for r in dbpf.list_resources(path) if r.type == CLIP).data()
else:
    with open(path, "rb") as f:
        clip = f.read()
joints = s4clip.clip_joints(os.path.join(EXPORT, "data", "rig_rest_adult.json"), clip, mirror=mirror == "1")
with open(pose, encoding="utf-8") as f:
    bones = json.load(f)["bones"]
errors = {}
for b in bones:
    name = "b__%s__" % b["name"]
    # The shape of the face (CAS_*) and slots stay as the game has them.
    if name in joints and "CAS_" not in name and "slot" not in name and any(k in name for k in BODY):
        errors[b["name"]] = math.dist(joints[name], b["position"]) * 100
info = s4clip.read_clip(clip)
worst = max(errors, key=errors.get)
print(json.dumps({"clip": info["clip_name"], "channels": len(info["channels"]), "seconds": (info["ticks"] - 1) * info["tick"],
                  "joints": len(errors), "worst": worst, "worst_cm": errors[worst]}))
