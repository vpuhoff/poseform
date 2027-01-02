const digits = ["Thumb", "Index", "Mid", "Ring", "Pinky"];
const DEGREE = Math.PI / 180,
  // Bend of each finger joint towards the palm and its freedom sideways, in degrees.
  FINGER_BEND = [
    [-40, 95, 30],
    [-10, 110, 10],
    [-10, 85, 10],
  ],
  KNEE_BEND = [-4, 150, 9],
  THIGH_TWIST = 50,
  NECK_LEAN = 40,
  HIP_LEAN = 60,
  // How far a thigh and the hips can close towards each other.
  HIP_BEND = 120,
  // How much of the turn of the hips the chest adds to its own.
  CHEST_LEAN = 0.7;
const undo = (q) => [-q[0], -q[1], -q[2], q[3]],
  ease = (x, a, b) => {
    let t = clamp((x - a) / (b - a));
    return t * t * (3 - 2 * t);
  },
  // The direction v without its part along the bone.
  square = (v, bone) => unit(sub(v, mul(bone, dot(v, bone))));
/**
 * Turns a bone to the target the way a hinge does: from its parent, without twist and within the limits.
 * along and forward are the bone and the way it bends, both at rest.
 */
function hinge(parent, along, forward, target, [min, max, side]) {
  along = unit(along);
  forward = square(forward, along);
  let across = cross(along, forward),
    d = unit(rotate(undo(parent), target)),
    bend = Math.atan2(dot(d, forward), dot(d, along)) / DEGREE;
  // Past the middle of the forbidden arc the joint is closed too far, not bent backwards.
  if (bend < (min + max) / 2 - 180) bend += 360;
  bend = clamp(bend, min, max) * DEGREE;
  let lean = Math.asin(clamp(dot(d, across), -1, 1));
  lean = clamp(lean, -side * DEGREE, side * DEGREE);
  let inPlane = add(mul(along, Math.cos(bend)), mul(forward, Math.sin(bend)));
  return turn(
    parent,
    align(along, add(mul(inPlane, Math.cos(lean)), mul(across, Math.sin(lean)))),
  );
}
/**
 * How far the thigh turns around itself, in radians. A bent knee shows it by the plane of the bend;
 * on a straight leg only the toes tell where the knee looks, and the ankle takes a part of that turn.
 */
function thighTwist(thigh, along, shin, foot) {
  along = unit(along);
  let back = square([0, 0, -1], along),
    across = cross(along, back),
    flat = (v) => {
      let d = rotate(undo(thigh), unit(v));
      return [dot(d, back), dot(d, across)];
    };
  let [x, y] = flat(shin),
    knee = Math.atan2(y, x),
    // A knee that seems to bend forwards is an error of depth and says nothing about the turn.
    sure = ease(Math.hypot(x, y), 0.1, 0.35) * (1 - ease(Math.abs(knee), 1.3, 2)),
    toes = 0;
  if (foot) {
    let [u, w] = flat(foot);
    toes = 0.6 * Math.atan2(-w, -u) * ease(Math.hypot(u, w), 0.3, 0.6);
  }
  let limit = THIGH_TWIST * DEGREE;
  return clamp(knee * sure + toes * (1 - sure), -limit, limit);
}
/**
 * Turns the neck so that the ears are where the photos show them from the shoulders.
 * The head keeps its own turn, which also moves the ears; the neck does the rest, within its limits.
 */
function leanNeck(rot, [x, y, z], m) {
  let shoulders = mix(B.L_UpperArm.rest, B.R_UpperArm.rest, 0.5),
    ears = [0, B.L_Eye.rest[1], B.Head.rest[2]],
    bone = sub(B.Head.rest, B.Neck.rest),
    chest = rot.Spine2;
  let head = sub(
      mul([x * m, y, z], Math.hypot(...sub(ears, shoulders))),
      rotate(rot.Head, sub(ears, B.Head.rest)),
    ),
    way = unit(sub(head, rotate(chest, sub(B.Neck.rest, shoulders)))),
    straight = unit(rotate(chest, bone)),
    angle = Math.acos(clamp(dot(way, straight), -1, 1)),
    most = NECK_LEAN * DEGREE;
  if (angle > most) {
    // As far as a neck can go, towards the same side.
    let side = square(way, straight);
    way = add(mul(straight, Math.cos(most)), mul(side, Math.sin(most)));
  }
  return turn(align(rotate(rot.Neck, bone), way), rot.Neck);
}
/**
 * How far the hips tip forwards, in radians, for the line from the hips to the shoulders to lean as the photos show.
 * The chest alone cannot do it: the spine bends up to it gradually, so the shoulders stay almost above the hips,
 * and the hands that hang in front of the thighs end up inside them.
 * Raised thighs leave the hips less room: a person who hugs their knees bends the back instead.
 */
function hipLean(root, torso, line, thighs) {
  let at = (n) => B[n].rest,
    hips = mix(at("L_Thigh"), at("R_Thigh"), 0.5),
    shoulders = mix(at("L_UpperArm"), at("R_UpperArm"), 0.5),
    forwards = (v) => {
      let d = rotate(undo(root), v);
      return Math.atan2(d[2], Math.hypot(d[0], d[1]));
    },
    raised = thighs.map((v) => {
      let d = rotate(undo(root), v);
      return Math.atan2(d[2], -d[1]) / DEGREE;
    }),
    most = clamp(HIP_BEND - Math.max(0, ...raised), 0, HIP_LEAN),
    lean = 0;
  for (let step = 0; step < 12; step++) {
    let rot = spine(root, torso, lean, 1),
      way = rotate(rot.Pelvis, sub(at("Pelvis"), hips));
    // The spine starts from the root, next to the hips, and does not move with them.
    way = add(way, rotate(root, sub(at("Spine0"), at("Pelvis"))));
    way = add(way, rotate(rot.Spine0, sub(at("Spine1"), at("Spine0"))));
    way = add(way, rotate(rot.Spine1, sub(at("Spine2"), at("Spine1"))));
    way = add(way, rotate(rot.Spine2, sub(shoulders, at("Spine2"))));
    lean = clamp(
      lean + forwards(line) - forwards(way),
      -HIP_LEAN * DEGREE,
      most * DEGREE,
    );
  }
  // Upside down the same turn would go the other way.
  return lean * ease(line[1], -0.1, 0.2);
}
/** The hips and the spine: each joint takes its share of the way from the hips to the chest. */
function spine(root, torso, lean, t) {
  let hips = turn(root, axis(X, lean * t)),
    chest = turn(torso, axis(X, lean * CHEST_LEAN)),
    rot = { Pelvis: hips };
  for (let [i, n] of ["Spine0", "Spine1", "Spine2"].entries())
    rot[n] = blend(hips, chest, (t * (i + 1)) / 3);
  return rot;
}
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
  // On a photo from the side or the back the whole body is turned, not only the chest.
  // Small turns stay in the spine: the depth of the hips on one photo is not reliable enough for them.
  let root = I,
    across = !p.sample && v(24, 23);
  if (across) {
    let yaw = -Math.atan2(across[2] * m, across[0] * m);
    let [from, full] = p.depth ? [5, 15] : [35, 60];
    root = axis(Y, yaw * t * ease(Math.abs(yaw) / DEGREE, from, full));
    rot.ROOT_bind = root;
  }
  let torso = I,
    lean = 0;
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
    // One photo does not show the depth well enough to tip the hips.
    if (p.lean && d[23] && d[24]) {
      let thighs = [v(23, 25), v(24, 26)].filter(Boolean);
      lean = hipLean(root, torso, up, thighs);
    }
  }
  let { Pelvis, ...back } = spine(root, torso, lean, t);
  Object.assign(rot, back);
  if (lean) rot.Pelvis = Pelvis;
  if (p.head) {
    let [a, b, c] = p.head;
    let q = turn(axis(Z, m * c), turn(axis(Y, m * b), axis(X, a)));
    rot.Head = blend(rot.Spine2, q, Math.max(t, f));
    rot.Neck = blend(rot.Spine2, rot.Head, 0.55);
    if (p.neck) rot.Neck = blend(rot.Neck, leanNeck(rot, p.neck, m), t);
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
    // The same for a leg: from the hips, which may be turned.
    let fromRoot = (rest, u) =>
      blend(root, turn(align(rotate(root, rest), u), root), t);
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
    let thigh = v(
      23 + k,
      25 + k,
      l ? [-0.045, -1, 0.02] : [-0.46, -0.9, 0.09],
    );
    rot[th] = thigh ? fromRoot(dir(th, ca), thigh) : root;
    let shin = v(
        25 + k,
        27 + k,
        l ? [-0.065, -1, -0.03] : [-0.46, -0.89, -0.06],
      ),
      foot = v(27 + k, 31 + k, l ? [-0.05, -1, 1] : [-0.48, -1, 0.17]);
    // The built-in example has directions made for the plain solver.
    if (shin && !p.sample) {
      let along = dir(th, ca),
        twist = thighTwist(rot[th], along, shin, foot);
      rot[th] = turn(rot[th], axis(along, twist * t));
      rot[ca] = blend(
        rot[th],
        hinge(rot[th], dir(ca, ft), [0, 0, -1], shin, KNEE_BEND),
        t,
      );
    } else target(ca, ft, shin, rot[th]);
    if (foot) rot[ft] = fromRoot(dir(ft, pre + "Toe"), foot);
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
    let palmSide = mul(
      cross(dir(j, pre + "Mid0"), dir(pre + "Pinky0", pre + "Index0")),
      s,
    );
    for (let i = 0; i < 5; i++) {
      let key = pre + digits[i],
        base = wrist;
      for (let z = 0; z < 3; z++) {
        let name = key + z,
          from = z < 2 ? dir(name, key + (z + 1)) : dir(key + "1", key + "2");
        if (hand) {
          // Each joint turns from the one before it: aimed from the wrist, curled fingers got twisted.
          let way = hv(1 + i * 4 + z, 2 + i * 4 + z);
          base = blend(
            base,
            i
              ? hinge(base, from, palmSide, way, FINGER_BEND[z])
              : turn(align(rotate(base, from), way), base),
            h,
          );
        }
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
