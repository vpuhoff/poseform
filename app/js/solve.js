const digits = ["Thumb", "Index", "Mid", "Ring", "Pinky"];
function solve() {
  if (prepared !== state.sex) geometry();
  let t = state.body / 100,
    h = state.hands / 100,
    f = state.face / 100,
    p = pose || {},
    w = p.world || {},
    d = p.points || {},
    m = state.mirror ? -1 : 1,
    rot = {},
    moves = {};
  let dir = (a, b) => sub(B[b].rest, B[a].rest);
  let v = (a, b, def) => {
    if (!d[a] || !d[b]) return null;
    let dv = sub(d[b], d[a]),
      z = w[b] && w[a] ? w[a][2] - w[b][2] : 0;
    let r = unit([dv[0] * (p.aspect || 2 / 3), -dv[1], 0]),
      u = w[a] && w[b] ? unit(sub(w[b], w[a])) : null;
    let depth = clamp(u ? -u[2] : 0, -0.98, 0.98),
      flat = Math.sqrt(1 - depth * depth);
    let a3 = p.sample && def ? def : [r[0] * flat, r[1] * flat, depth];
    return [a3[0] * m, a3[1], a3[2]];
  };
  let torso = I;
  if (d[11] && d[12]) {
    let right = v(12, 11, [1, -0.075, 0]);
    right = mul(right, m);
    let up = d[23] && d[24] ? unit(add(v(23, 11), v(24, 12))) : Y;
    if (p.sample) up = [-0.115 * m, 1, 0];
    torso = turn(
      axis(Y, clamp(-Math.atan2(right[2], right[0]), -3.14, 3.14)),
      turn(
        axis(Z, Math.atan2(-up[0], up[1])),
        axis(X, clamp(up[2] * 0.85, -0.95, 0.95)),
      ),
    );
  }
  for (let [i, n] of ["Spine0", "Spine1", "Spine2"].entries())
    rot[n] = blend(I, torso, (t * (i + 1)) / 3);
  if (p.head) {
    let [a, b, c] = p.head;
    let q = turn(axis(Z, m * c), turn(axis(Y, m * b), axis(X, a)));
    rot.Head = blend(rot.Spine2, q, Math.max(t, f));
    rot.Neck = blend(rot.Spine2, rot.Head, 0.55);
  }
  let expr = p.expr || {},
    val = (k, s = "") => {
      let src = k.startsWith("eye")
        ? "eye"
        : k.startsWith("brow")
          ? "brow"
          : k.startsWith("jaw")
            ? "jaw"
            : "mouth";
      let key =
        src + "_" + (["brow", "eye"].includes(src) ? s : "") + "_weight";
      return (clamp(expr[k] || 0) * f * (state[key] ?? 100)) / 100;
    };
  rot.Jaw = turn(rot.Head || rot.Spine2, axis(X, val("jawOpen") * 0.42));
  moves.LoLip = [
    0,
    -0.004 * val("mouthLowerDownLeft"),
    0.003 * val("mouthPucker"),
  ];
  moves.UpLip = [
    0,
    0.004 * val("mouthUpperUpLeft"),
    0.006 * val("mouthPucker"),
  ];
  for (let s of [1, -1]) {
    let l = s * m > 0,
      side = l ? "Left" : "Right",
      k = l ? 0 : 1,
      pre = s > 0 ? "L_" : "R_",
      a = pre + "UpperArm",
      e = pre + "Forearm",
      j = pre + "Hand",
      th = pre + "Thigh",
      ca = pre + "Calf",
      ft = pre + "Foot";
    let target = (n, b, u, base = I, amount = t) =>
      (rot[n] = u ? blend(base, align(dir(n, b), u), amount) : base);
    let arm = v(11 + k, 13 + k, l ? [0.72, -0.68, 0.15] : [-0.98, 0.22, 0.09]),
      fore = v(13 + k, 15 + k, l ? [-0.55, -0.68, 0.32] : [0.79, 0.39, 0.51]);
    target(a, e, arm, rot.Spine2);
    target(e, j, fore, rot[a]);
    if (arm && fore) {
      let bend = cross(arm, fore);
      if (Math.hypot(...bend) > 0.19) {
        let q = orient(dir(a, e), arm, Z, cross(bend, arm));
        rot[a] = blend(rot[a], q, 0.65 * t);
      }
    }
    target(
      th,
      ca,
      v(23 + k, 25 + k, l ? [-0.045, -1, 0.02] : [-0.46, -0.9, 0.09]),
    );
    target(
      ca,
      ft,
      v(25 + k, 27 + k, l ? [-0.065, -1, -0.03] : [-0.46, -0.89, -0.06]),
      rot[th],
    );
    let foot = v(27 + k, 31 + k, l ? [-0.05, -1, 1] : [-0.48, -1, 0.17]);
    if (foot) rot[ft] = blend(I, align(dir(ft, pre + "Toe"), foot), t);
    let hand = p[l ? "left" : "right"],
      palm = v(15 + k, 19 + k, l ? [-0.96, 0.2, 0.2] : [0.89, 0.36, -0.34]),
      across = v(17 + k, 19 + k, l ? [-0.28, 0.94, 0.1] : [-0.22, -0.92, 0.12]);
    const hv = (a, b) => {
      let [x, y, z] = sub(hand[b], hand[a]);
      return [m * x, -y, -z];
    };
    if (hand) {
      palm = hv(0, 9);
      across = hv(17, 5);
    }
    let wrist = rot[e];
    if (palm && across)
      wrist = blend(
        wrist,
        orient(
          dir(j, pre + "Mid0"),
          palm,
          dir(pre + "Pinky0", pre + "Index0"),
          across,
        ),
        h,
      );
    rot[j] = wrist;
    let twist = turn(
      align(rotate(wrist, dir(e, j)), rotate(rot[e], dir(e, j))),
      wrist,
    );
    rot[e] = blend(rot[e], twist, 0.58);
    rot[pre + "ForearmTwist"] = blend(rot[e], twist, 0.83);
    for (let i = 0; i < 5; i++) {
      let key = pre + digits[i],
        base = wrist;
      for (let z = 0; z < 3; z++) {
        let name = key + z,
          from = z < 2 ? dir(name, key + (z + 1)) : dir(key + "1", key + "2");
        if (hand)
          base = blend(
            wrist,
            turn(
              align(rotate(wrist, from), hv(1 + i * 4 + z, 2 + i * 4 + z)),
              wrist,
            ),
            h,
          );
        else if (p.sample && i > 0)
          base = turn(axis(Z, (l ? 1 : -1) * s * (i - 2.3) * 0.045 * h), wrist);
        rot[name] = base;
      }
    }
    let get = (n) => val(n + side, pre[0]),
      sm = get("mouthSmile") - get("mouthFrown"),
      eye = get("eyeBlink"),
      brow = get("browOuterUp") - get("browDown");
    moves[pre + "Mouth"] = [
      s * (0.005 * sm - 0.009 * val("mouthPucker")),
      0.01 * sm,
      0.002 * val("mouthPucker"),
    ];
    moves[pre + "Cheek"] = [
      0,
      (0.004 * sm * state["cheek_" + pre + "weight"]) / 100,
      0,
    ];
    moves[pre + "Squint"] = [0, 0.005 * get("eyeSquint"), 0];
    let inner = val("browInnerUp", pre[0]) - get("browDown"),
      outer = brow;
    moves[pre + "InBrow"] = [0, 0.009 * inner, 0];
    moves[pre + "MidBrow"] = [0, (0.009 * (inner + outer)) / 2, 0];
    moves[pre + "OutBrow"] = [0, 0.009 * outer, 0];
    let head = rot.Head || rot.Spine2;
    rot[pre + "UpLid"] = turn(
      head,
      axis(X, 0.38 * eye - 0.11 * get("eyeWide")),
    );
    rot[pre + "LoLid"] = turn(
      head,
      axis(X, -0.13 * eye - 0.07 * get("eyeSquint")),
    );
    rot[pre + "Eye"] = turn(
      head,
      turn(
        axis(Y, 0.55 * s * (get("eyeLookOut") - get("eyeLookIn"))),
        axis(X, 0.45 * (get("eyeLookDown") - get("eyeLookUp"))),
      ),
    );
  }
  localAdjust(rot, moves);
  for (let b of rig) {
    let par = rig[b.parent];
    b.q = rot[b.name] || par?.q || I;
    b.pos = par
      ? add(
          par.pos,
          rotate(par.q, add(sub(b.rest, par.rest), moves[b.name] || [0, 0, 0])),
        )
      : b.rest;
    b.off = sub(b.pos, rotate(b.q, b.rest));
    b.mat = [...rotate(b.q, X), ...rotate(b.q, Y), ...rotate(b.q, Z), ...b.off];
  }
  ground = Infinity;
  let data = new Float32Array(model.length * 8),
    i = 0;
  for (let {
    v: [x, y, z],
    skin,
    n: [a, b, c],
    uv,
  } of model) {
    for (let j = 0; j < skin.length; j += 2) {
      let mat = rig[skin[j]].mat,
        weight = skin[j + 1];
      for (let k = 0; k < 3; k++) {
        data[i + k] +=
          weight * (x * mat[k] + y * mat[k + 3] + z * mat[k + 6] + mat[k + 9]);
        data[i + k + 3] +=
          weight * (a * mat[k] + b * mat[k + 3] + c * mat[k + 6]);
      }
    }
    data[i + 6] = uv[0];
    data[i + 7] = uv[1];
    ground = Math.min(ground, data[i + 1]);
    i += 8;
  }
  ground -= state.root__height / 100;
  for (let j = 1; j < data.length; j += 8) data[j] -= ground;
  return data;
}
