"""Клип из позы Poseform против образца релиза 1.4.37 (проверен в игре).

python3 -m unittest discover -s src/sims4_export/tests -p 'test_*.py'
"""
import json
import math
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
TOOLS = os.path.join(HERE, "..", "tools")
sys.path.insert(0, TOOLS)
import dbpf  # noqa: E402
import s4clip  # noqa: E402
import poseform_to_sims4 as tool  # noqa: E402

FIX = os.path.join(HERE, "fixtures")
DATA = os.path.join(HERE, "..", "data")
RIG = os.path.join(DATA, "rig_rest_adult.json")
NAME = "a_CAS_trait_romantic_m_cockHeadAndSway_x"
TEMPLATE = os.path.join(DATA, "templates", NAME + ".clip")
POSE = os.path.join(FIX, "pose_poseform.json")
OUR_POSE = os.path.join(ROOT, "references", "pose_book4", "pose_book4.json")


def angle(a, b):
    a, b = s4clip.q_norm(a), s4clip.q_norm(b)
    dot = min(1.0, abs(sum(x * y for x, y in zip(a, b))))
    return math.degrees(2 * math.acos(dot))


def channels_json():
    return json.load(open(os.path.join(FIX, "clip_channels.json")))["channels"]


class Format(unittest.TestCase):
    def setUp(self):
        self.template = open(TEMPLATE, "rb").read()

    def test_decode_matches_reference(self):
        info = s4clip.read_clip(self.template)
        self.assertEqual(info["clip_name"], NAME)
        self.assertEqual(info["ticks"], 301)
        ref = channels_json()
        self.assertEqual(len(info["channels"]), len(ref))
        for ch, r in zip(info["channels"], ref):
            self.assertEqual(ch["fnv32"], int(r["fnv32"], 16))
            self.assertEqual(ch["kind"], (r["sub"], r["type"]))
            for a, b in zip(ch["values"], r["decoded"]):
                self.assertAlmostEqual(a, b, places=6)

    def test_header_is_byte_exact(self):
        header = open(os.path.join(FIX, NAME + ".clipheader"), "rb").read()
        self.assertEqual(s4clip.write_clip(self.template, []), header)

    def test_reencode_exact_values(self):
        # exact в образце округлены до 7 знаков, поэтому сравниваем раскодированное, а не байты.
        ref = channels_json()
        chans = [(int(r["fnv32"], 16), (r["sub"], r["type"]), r["exact"]) for r in ref]
        out = s4clip.read_clip(s4clip.write_clip(self.template, chans))["channels"]
        base = s4clip.read_clip(self.template)["channels"]
        for a, b in zip(out, base):
            for x, y in zip(a["values"], b["values"]):
                self.assertAlmostEqual(x, y, places=5)

    def test_rename(self):
        clip = s4clip.write_clip(self.template, [], clip_name="a_test_pose_x")
        self.assertEqual(s4clip.read_clip(clip)["clip_name"], "a_test_pose_x")


class PoseToClip(unittest.TestCase):
    def test_pose_matches_reference_channels(self):
        rig = s4clip.load_rig(RIG)
        chans, missing = s4clip.pose_channels(rig, POSE, open(TEMPLATE, "rb").read(), mirror=True)
        self.assertEqual(missing, [])
        worst_rot = worst_pos = 0.0
        for (_, kind, v), r in zip(chans, channels_json()):
            if kind == s4clip.ROT:
                worst_rot = max(worst_rot, angle(v, r["exact"]))
            else:
                worst_pos = max(worst_pos, math.dist(v, r["exact"]))
        self.assertLess(worst_rot, 0.05)       # градусы
        self.assertLess(worst_pos, 0.00001)    # метры

    def test_without_mirror_differs(self):
        rig = s4clip.load_rig(RIG)
        tpl = open(TEMPLATE, "rb").read()
        a, _ = s4clip.pose_channels(rig, POSE, tpl, mirror=True)
        b, _ = s4clip.pose_channels(rig, POSE, tpl, mirror=False)
        self.assertGreater(max(angle(x[2], y[2]) for x, y in zip(a, b) if x[1] == s4clip.ROT), 5)


class TraitPackage(unittest.TestCase):
    def build(self, pose):
        out = os.path.join(tempfile.mkdtemp(), "trait.package")
        proc = subprocess.run([sys.executable, os.path.join(TOOLS, "poseform_to_sims4.py"), "trait", pose,
                               "--out", out], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return {r.type: r for r in dbpf.list_resources(out)}

    def check_joints(self, pose, limit_cm, body_only=False):
        res = self.build(pose)
        clip = res[tool.CLIP_TYPE].data()
        joints = s4clip.clip_joints(RIG, clip)
        pos = {}
        for b in json.load(open(pose))["bones"]:
            pos["b__" + b["name"] + "__"] = b["position"]
            pos["b__" + b["name"]] = b["position"]
        # Слоты и кости формы лица CAS_* Poseform подгоняет под свою модель, в игре их ставит
        # покой рига и ползунки CAS; ROOT и Prop остаются в покое.
        skip = ("slot", "ROOT__", "Prop__", "b__CAS_")
        body = ("Spine", "Neck", "Head", "Clavicle", "UpperArm", "Forearm", "Hand__", "Thumb", "Index",
                "_Mid0", "_Mid1", "_Mid2", "Ring", "Pinky", "Pelvis", "Thigh", "Calf", "Foot", "Toe")
        errs = {n: math.dist(joints[n], pos[n]) * 100 for n in joints
                if n in pos and not any(s in n for s in skip)
                and (not body_only or any(b in n for b in body) and "slot" not in n)}
        self.assertLess(max(errs.values()), limit_cm, sorted(errs.items(), key=lambda x: -x[1])[:3])
        return res

    def test_package_keys(self):
        res = self.build(POSE)
        inst = tool.fnv64(NAME)
        self.assertEqual(inst, 0xDF8B7CE7E352F410)  # ключ из релиза Mortimer_book_CAS_Romantic_m
        for t in (tool.CLIP_TYPE, tool.CLIP_HEADER_TYPE):
            self.assertEqual((res[t].group, res[t].instance, res[t].compression), (0, inst, 0x5A42))
        self.assertEqual(s4clip.read_clip(res[tool.CLIP_HEADER_TYPE].data())["channels"], [])

    def test_reference_pose_roundtrip(self):
        self.check_joints(POSE, 0.05)

    def test_our_pose_roundtrip(self):
        if not os.path.isfile(OUR_POSE):
            self.skipTest("нет references/pose_book4")
        # Лицо модели Poseform подогнано под её форму (CAS_*), сверяем скелет тела.
        self.check_joints(OUR_POSE, 0.1, body_only=True)


if __name__ == "__main__":
    unittest.main()
