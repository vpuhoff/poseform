const defaults = {
    body: 100,
    hands: 100,
    face: 100,
    mirror: false,
    sex: 0,
    texture: true,
    bones: false,
  },
  state = { ...defaults };
let rig,
  B,
  parts,
  model,
  indices,
  pose,
  refData,
  prepared,
  ground = 0;
const demoData = {
  points: {
    0: [557, 219],
    11: [702, 371],
    12: [402, 344],
    13: [835, 507],
    14: [215, 283],
    15: [725, 628],
    16: [397, 218],
    17: [669, 650],
    18: [459, 221],
    19: [655, 597],
    20: [494, 169],
    21: [692, 584],
    22: [458, 236],
    23: [666, 747],
    24: [513, 755],
    25: [643, 1061],
    26: [318, 1059],
    27: [612, 1382],
    28: [107, 1378],
    31: [603, 1460],
    32: [46, 1440],
  },
  expr: {
    mouthSmileLeft: 0.68,
    mouthSmileRight: 0.72,
    eyeSquintLeft: 0.23,
    eyeSquintRight: 0.23,
    browInnerUp: 0.1,
  },
  head: [-0.03, 0, 0.012],
  sample: true,
};
for (let p of Object.values(demoData.points)) {
  p[0] /= 1024;
  p[1] /= 1536;
  p.push(0);
}
async function loadModel() {
  let res = await fetch("static/model.json.gz");
  if (!res.ok) throw Error("static/model.json.gz");
  let stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  let [joints, meshes] = await new Response(stream).json();
  rig = joints.map(([name, parent, r]) => ({ name, parent, r }));
  B = Object.fromEntries(rig.map((b) => [b.name, b]));
  parts = meshes;
}
function fit(male, p, name) {
  let [x, y, z] = p;
  if (!male) return p;
  const f = clamp((y - 1.05) / 0.38) * clamp((1.72 - y) / 0.18),
    side = clamp((Math.abs(x) - 0.145) / 0.055);
  let sign = Math.sign(x);
  if (Math.abs(x) > 0.2 && y < 1.61) x += 0.045 * sign;
  else
    x *=
      1 +
      0.27 * f +
      0.06 * clamp((y - 1.03) / 0.13) * clamp((1.56 - y) / 0.18) +
      0.1 * clamp((y - 1.61) / 0.09);
  if (name === "Top" && y > 1.19 && z > 0.06)
    z -=
      0.043 *
      Math.exp(-((y - 1.43) ** 2) / 0.009) *
      (1 - side) *
      clamp((z - 0.06) / 0.045);
  if (name === "Head" && y < 1.73) {
    x *= 1 + 0.2 * clamp((1.73 - y) / 0.055);
    y -= 0.008 * clamp((1.69 - y) / 0.05);
  }
  if (name === "Head" && z > 0.075 && y > 1.68 && y < 1.79)
    z += 0.004 * Math.exp(-((y - 1.758) ** 2) / 0.0003);
  if (name === "Hair") {
    let base = 1.75 - 0.07 * clamp((0.08 - z) * 6);
    y = base + (y - base) * (y < base ? 0.19 : 0.94);
    z *= 0.84;
  }
  return [x, y * 1.035, z];
}
function geometry() {
  prepared = state.sex;
  for (let b of rig) b.rest = fit(state.sex, b.r);
  let verts = [],
    idx = [];
  for (let [name, rows, faces] of parts) {
    if (
      state.sex &&
      ["Earrings", "Fingernails", "Hair", "Bottom"].includes(name)
    )
      continue;
    let offset = verts.length;
    for (let a of rows)
      verts.push({
        v: fit(state.sex, a.slice(0, 3), name),
        n: a.slice(3, 6),
        uv: a.slice(6, 8),
        skin: a.slice(8),
        group: name,
      });
    for (let t of faces) idx.push(offset + t);
  }
  if (state.sex) tailor(verts, idx);
  model = verts;
  indices = new Uint16Array(idx);
}
function tailor(verts, idx) {
  let bone = (n) => rig.indexOf(B[n]);
  function surface(rows, fn, n = 40) {
    let start = verts.length;
    for (let row = 0; row < rows; row++)
      for (let i = 0; i <= n; i++) {
        let a = (i / n) * Math.PI * 2;
        let [v, normal, uv, skin] = fn(row, a);
        verts.push({ v, n: unit(normal), uv, skin, group: "Tailored" });
        if (row && i) {
          let j = start + row * (n + 1) + i;
          idx.push(j - n - 2, j - n - 1, j, j - n - 2, j, j - 1);
        }
      }
  }
  let profile = [
    [0.126, 0.052, 0.063, 0],
    [0.15, 0.056, 0.066, 0],
    [0.18, 0.052, 0.061, 0],
    [0.21, 0.059, 0.065, 0],
    [0.24, 0.055, 0.064, 0],
    [0.38, 0.066, 0.075, 0],
    [0.49, 0.067, 0.073, 0.1],
    [0.53, 0.069, 0.076, 0.5],
    [0.56, 0.068, 0.077, 0.89],
    [0.63, 0.075, 0.081, 1],
    [0.74, 0.086, 0.093, 1],
    [0.88, 0.093, 0.119, 1],
    [0.95, 0.094, 0.132, 1],
    [1.02, 0.092, 0.133, 0.9],
    [1.08, 0.084, 0.116, 0.46],
    [1.13, 0.072, 0.111, 0.15],
    [1.146, 0.078, 0.121, 0],
    [1.164, 0.078, 0.119, 0],
    [1.178, 0.068, 0.108, 0],
  ];
  for (let sign of [1, -1]) {
    let s = sign > 0 ? "L_" : "R_";
    surface(profile.length, (i, a) => {
      let [y, rx, rz, t] = profile[i],
        x = 0.097 - 0.018 * y,
        k = clamp((y - 0.935) / 0.16),
        r = clamp((y - 1.02) / 0.12);
      let sn = Math.sin(a),
        cs = Math.cos(a),
        cx = sign * x + rx * sn,
        cz = rz * cs;
      let h = sign * sn;
      if (y > 0.92) {
        cx = sign * ((1 + h) * (0.086 - r * 0.002) - 0.006);
        cz = rz * cs * Math.sqrt((1.1 + h + 1) / (1.08 + h));
      }
      let w = clamp((y - 1.0) / 0.135);
      let skin =
        y < 0.91
          ? [bone(s + "Calf"), 1 - t, bone(s + "Thigh"), t]
          : [bone(s + "Thigh"), 1 - w, bone("Pelvis"), w];
      return [
        [cx, y * 1.035, cz * 0.92 - 0.007],
        [sn * (1 - k * 0.5) + k * sign * 0.45, 0.03, cs],
        [0.08 + (0.11 * i) / profile.length, 0.709 + (0.038 * a) / 6.29],
        skin,
      ];
    });
  }
  surface(
    19,
    (i, a) => {
      let s = Math.sin(a),
        c = Math.cos(a),
        t = i / 18,
        edge = 1.36 + 0.84 * clamp(0.5 - 0.78 * c) + 0.04 * Math.cos(4 * a),
        b = (1 - t) * edge;
      let tuft =
        0.014 * Math.max(0, c) * Math.sin(b * 2.1) +
        0.003 * Math.sin(11 * a + b * 3) * Math.sin(b);
      let v = [
        0.098 * Math.sin(b) * s + 0.017 * t * t,
        (1.756 + (0.136 + tuft) * Math.cos(b)) * 1.035,
        -0.005 + (0.115 + tuft) * Math.sin(b) * c,
      ];
      return [
        v,
        [s * Math.sin(b), Math.cos(b), c * Math.sin(b)],
        [0.024 + (0.43 * a) / 6.29, 0.202 - 0.15 * t],
        [bone("Head"), 1],
      ];
    },
    60,
  );
}
