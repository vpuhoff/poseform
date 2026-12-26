"""python3 -m unittest discover -s src/sims4_export/tests -p 'test_*.py'"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
import poseform_to_sims4 as tool  # noqa: E402

TOOL = os.path.join(HERE, "..", "tools", "poseform_to_sims4.py")
RIG = os.path.join(ROOT, "tools", "poseform", "models", "MortimerGoth", "MortimerGoth.dae")
POSE = os.path.join(ROOT, "references", "pose_book4", "pose_book4.json")


class Hashes(unittest.TestCase):
    def test_fnv1_reference_vectors(self):
        # Эталоны FNV-1 (не 1a): http://www.isthe.com/chongo/tech/comp/fnv/
        self.assertEqual(tool.fnv32(""), 0x811C9DC5)
        self.assertEqual(tool.fnv32("a"), 0x050C5D7E)
        self.assertEqual(tool.fnv64(""), 0xCBF29CE484222325)
        self.assertEqual(tool.fnv64("a"), 0xAF63BD4C8601B7BE)
        self.assertEqual(tool.fnv64("foobar"), 0x340D8765A4DDA9C2)

    def test_lowercase_and_high_bit(self):
        self.assertEqual(tool.fnv64("A_Pose"), tool.fnv64("a_pose"))
        self.assertEqual(tool.fnv64("x", True), tool.fnv64("x") | (1 << 63))


class Package(unittest.TestCase):
    def test_package_from_clips(self):
        if not shutil.which("s4tk-build"):
            self.skipTest("нет s4tk-build")
        tmp = tempfile.mkdtemp()
        clip = os.path.join(tmp, "a_poseform_test.clip")
        with open(clip, "wb") as f:
            f.write(b"\0" * 128)  # содержимое не разбирается, проверяется сборка
        out = os.path.join(tmp, "out", "poses.package")
        subprocess.run([sys.executable, TOOL, "package", "--out", out, clip], check=True, capture_output=True)
        self.assertTrue(os.path.getsize(out) > 128)
        man = json.load(open(os.path.splitext(out)[0] + ".manifest.json"))
        self.assertEqual(man["resources"][0]["type"], "0x6B20C4F3")
        self.assertEqual(man["clips"]["a_poseform_test"], "0x%016X" % tool.fnv64("a_poseform_test"))

    def test_rejects_bad_name(self):
        tmp = tempfile.mkdtemp()
        clip = os.path.join(tmp, "плохое имя.clip")
        open(clip, "wb").write(b"\0" * 128)
        proc = subprocess.run([sys.executable, TOOL, "package", "--out", os.path.join(tmp, "x.package"), clip],
                              capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)


class Blend(unittest.TestCase):
    def test_blend_on_dae_rig(self):
        if not shutil.which("blender") or not os.path.isfile(RIG) or not os.path.isfile(POSE):
            self.skipTest("нет Blender, рига или позы")
        tmp = tempfile.mkdtemp()
        out = os.path.join(tmp, "poses.blend")
        proc = subprocess.run([sys.executable, TOOL, "blend", "--rig", RIG, "--out", out,
                               "--name", "a_poseform_reading", POSE], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        rep = json.load(open(os.path.join(tmp, "poses_report.json")))
        pose = rep["poses"][0]
        self.assertEqual(pose["action"], "a_poseform_reading")
        self.assertEqual(pose["bones_posed"], 165)
        self.assertLess(pose["joint_error_cm_max"], 0.5)

    def test_rejects_non_poseform_json(self):
        tmp = tempfile.mkdtemp()
        bad = os.path.join(tmp, "bad.json")
        json.dump({"state": {}}, open(bad, "w"))
        proc = subprocess.run([sys.executable, TOOL, "blend", "--rig", RIG, "--out", os.path.join(tmp, "x.blend"), bad],
                              capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("bones", proc.stderr)


if __name__ == "__main__":
    unittest.main()
