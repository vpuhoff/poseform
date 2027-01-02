// Merges the poses recognised on several photos of one person into a single pose.
// A classic script injected before bridge.js; it uses the app's own vector and quaternion helpers.
//
// A photo shows directions across the frame well and depth badly. So every bone seen on a photo is
// a measurement that is trusted across the frame and hardly at all along the camera axis, and the
// joints are the least-squares fit of all the measurements. The cameras need no calibration: their
// angles are found from the pose itself. The result stands upright and faces the way it does on the first photo.
window.__views = (() => {
  // MediaPipe joints. Includes every pair the app's solver reads.
  const BONES = [[11, 12], [23, 24], [23, 11], [24, 12], [23, 12], [24, 11], [0, 11], [0, 12], [11, 13], [12, 14], [13, 15], [14, 16],
    [15, 19], [16, 20], [15, 17], [16, 18], [17, 19], [18, 20], [23, 25], [24, 26], [25, 27], [26, 28], [27, 31], [28, 32],
    [7, 8], [7, 11], [8, 12], [7, 12], [8, 11]] // the ears show where the neck leans
  const DEPTH = .1 // weight of depth against directions in the frame
  const DEGREES = 180 / Math.PI
  const flip = ([x, y, z]) => [x, -y, -z] // photo axes (y down, z away) <-> model axes
  const back = q => [-q[0], -q[1], -q[2], q[3]]

  /** Gaussian elimination; `b` holds one row of right-hand sides per equation. */
  function linear(a, b) {
    const n = a.length, m = a.map((row, i) => [...row, ...b[i]])
    for (let c = 0; c < n; c++) {
      let p = c
      for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r
      ;[m[c], m[p]] = [m[p], m[c]]
      for (let r = 0; r < n; r++) if (r !== c) {
        const f = m[r][c] / m[c][c]
        if (f) for (let k = c; k < m[r].length; k++) m[r][k] -= f * m[c][k]
      }
    }
    return m.map((row, i) => row.slice(n).map(v => v / row[i]))
  }

  /** The bones of one photo as vectors in its own camera frame, read the way the app's solver reads them. */
  function measure({ data, visibility }) {
    const { points, world, aspect } = data, out = new Map()
    if (!world) return out
    BONES.forEach(([a, b], i) => {
      if (!points[a] || !points[b]) return
      const flat = unit([(points[b][0] - points[a][0]) * aspect, points[a][1] - points[b][1], 0]), w = flip(sub(world[b], world[a]))
      const length = Math.hypot(...w), depth = w[2] / (length || 1), across = Math.sqrt(1 - Math.min(1, depth * depth))
      out.set(i, { v: mul([flat[0] * across, flat[1] * across, depth], length), w: (visibility?.[a] ?? 1) * (visibility?.[b] ?? 1) })
    })
    return out
  }

  /** Horn's method: the rotation that best turns the bones of a photo into the given ones. */
  function rotation(bones, target) {
    const k = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    for (const [i, { v, w }] of bones) if (target.has(i)) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) k[r][c] += w * v[r] * target.get(i)[c]
    const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = k
    let n = [[xx - yy - zz, xy + yx, zx + xz, yz - zy], [xy + yx, yy - xx - zz, yz + zy, zx - xz], [zx + xz, yz + zy, zz - xx - yy, xy - yx], [yz - zy, zx - xz, xy - yx, xx + yy + zz]]
    const shift = Math.max(...n.map(r => r.reduce((s, v) => s + Math.abs(v), 0))) || 1
    n = n.map((r, i) => r.map((v, j) => v / shift + (i === j ? 1 : 0)))
    // Repeated squaring leaves the eigenvector of the largest eigenvalue in every column.
    for (let step = 0; step < 16; step++) {
      n = n.map(r => n[0].map((_, j) => r.reduce((s, v, m) => s + v * n[m][j], 0)))
      const top = Math.max(...n.flat().map(Math.abs)); n = n.map(r => r.map(v => v / top))
    }
    return unit(n.reduce((best, r) => Math.hypot(...r) > Math.hypot(...best) ? r : best))
  }

  /**
   * Which way is up. The bones alone cannot tell: the merged pose and all the cameras can lean together, and the
   * poorly seen depth of the first photo makes them lean. But photos are rarely tilted sideways, so up is the
   * direction across the horizontal axes of all the cameras. If they all look along one line, that leaves the
   * answer open; then a weak preference for level cameras decides.
   */
  function upright(views) {
    const LEVEL = .03, axes = views.flatMap(({ q }) => [[rotate(q, X), 1], [rotate(q, Z), LEVEL]]), total = axes.reduce((s, [, w]) => s + w, 0)
    let n = [0, 1, 2].map(r => [0, 1, 2].map(c => (r === c ? 1 : 0) - axes.reduce((s, [a, w]) => s + w * a[r] * a[c], 0) / total))
    // Repeated squaring leaves the axis that is least like the given ones.
    for (let step = 0; step < 16; step++) {
      n = n.map(r => [0, 1, 2].map(c => r.reduce((s, v, m) => s + v * n[m][c], 0)))
      const top = Math.max(...n.flat().map(Math.abs)); n = n.map(r => r.map(v => v / top))
    }
    const up = unit(n.reduce((a, r) => Math.hypot(...r) > Math.hypot(...a) ? r : a))
    return align(dot(up, rotate(views[0].q, Y)) < 0 ? mul(up, -1) : up, Y)
  }

  /** A camera at a known angle around the model, not tilted sideways; angles are in radians, as in render. */
  const camera = (yaw, pitch) => turn(axis(Y, yaw), axis(X, -pitch))

  /**
   * One Gauss–Newton step: improves the camera angle, again trusting depth less.
   * If the angle around the model is known, only the pitch is sought, with a weak preference for a level camera.
   */
  function refine(view, target) {
    const h = [[1e-9, 0, 0], [0, 1e-9, 0], [0, 0, 1e-9]], g = [0, 0, 0], D = [1, 1, DEPTH]
    for (const [i, { v, w }] of view.bones) {
      const [x, y, z] = rotate(back(view.q), target.get(i)), e = sub(v, [x, y, z]), J = [[0, z, -y], [-z, 0, x], [y, -x, 0]]
      for (let r = 0; r < 3; r++) for (let a = 0; a < 3; a++) {
        g[a] += w * D[r] * J[r][a] * e[r]
        for (let b = 0; b < 3; b++) h[a][b] += w * D[r] * J[r][a] * J[r][b]
      }
    }
    if (view.yaw !== undefined) {
      const level = .03 * [...view.bones.values()].reduce((s, { v, w }) => s + w * dot(v, v), 0)
      view.pitch = clamp(view.pitch + clamp((g[0] - level * view.pitch) / (h[0][0] + level), -.2, .2), -1.5, 1.5)
      view.q = camera(view.yaw, view.pitch)
      return
    }
    const d = linear(h, g.map(v => [v])).flat(), angle = Math.hypot(...d)
    if (angle > 1e-9) view.q = unit(turn(view.q, axis(d, -Math.min(angle, .5))))
  }

  /** Joint positions from the bones of all the photos. */
  function joints(views) {
    const ids = [...new Set(views.flatMap(v => [...v.bones.keys()].flatMap(i => BONES[i])))], at = new Map(ids.map((id, i) => [id, i * 3]))
    const size = ids.length * 3, a = Array.from({ length: size }, (_, i) => Array.from({ length: size }, (_, j) => i === j ? 1e-7 : 0)), b = Array.from({ length: size }, () => [0])
    for (const { q, bones } of views) {
      const n = rotate(q, Z)
      for (const [i, { v, w }] of bones) {
        const [from, to] = BONES[i].map(id => at.get(id)), target = rotate(q, v)
        for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
          const m = w * ((r === c ? 1 : 0) - (1 - DEPTH) * n[r] * n[c])
          a[from + r][from + c] += m; a[to + r][to + c] += m; a[from + r][to + c] -= m; a[to + r][from + c] -= m
          b[to + r][0] += m * target[c]; b[from + r][0] -= m * target[c]
        }
      }
    }
    const x = linear(a, b).flat()
    return new Map(ids.map(id => [id, x.slice(at.get(id), at.get(id) + 3)]))
  }
  const vectors = found => new Map(BONES.flatMap(([a, b], i) => found.has(a) && found.has(b) ? [[i, sub(found.get(b), found.get(a))]] : []))

  /** How far, in degrees, the bones on the photo are from the merged pose as that camera would see it. */
  function mismatch(view, target) {
    let sum = 0, total = 0
    for (const [i, { v, w }] of view.bones) {
      const t = rotate(back(view.q), target.get(i)), weight = w * Math.hypot(v[0], v[1])
      sum += weight * Math.abs(Math.atan2(t[0] * v[1] - t[1] * v[0], t[0] * v[0] + t[1] * v[1])); total += weight
    }
    return sum / (total || 1) * DEGREES
  }

  /** The app keeps the head as three angles in the frame of the photo. */
  function turnHead([a, b, c], q) {
    const h = turn(q, turn(axis(Z, c), turn(axis(Y, b), axis(X, a)))), x = rotate(h, X)
    return [Math.atan2(rotate(h, Y)[2], rotate(h, Z)[2]), Math.asin(clamp(-x[2], -1, 1)), Math.atan2(x[1], x[0])]
  }

  const looks = expr => Object.keys(expr ?? {}).some(k => k.startsWith('eyeLook'))
  const best = (list, score) => list.reduce((top, v) => { const s = score(v); return s > (top?.s ?? 0) ? { v, s } : top }, null)?.v

  /**
   * views: [{ data: what analyze() found, visibility: [0..1 per joint], yaw: camera angle if known }], all with yaw or none.
   * Returns the pose and, for each photo, its camera angle and mismatch, or null if no torso is visible on it.
   */
  function merge(views) {
    const all = views.map(v => ({ ...v, bones: measure(v), q: I })), used = all.filter(v => v.bones.has(0) && v.bones.size > 4)
    if (!used.length) throw Error('Ни на одном фото не видно плеч: совместить ракурсы не по чему.')
    const known = used.every(v => v.yaw !== undefined)
    if (known) for (const view of used) { view.pitch = 0; view.q = camera(view.yaw, 0) }
    let target = new Map([...used[0].bones].map(([i, { v }]) => [i, rotate(used[0].q, v)]))
    for (const view of used.slice(1)) {
      let own = 0, other = 0
      for (const [i, { v }] of view.bones) if (target.has(i)) { own += Math.hypot(...v); other += Math.hypot(...target.get(i)) }
      for (const bone of view.bones.values()) bone.v = mul(bone.v, other / own)
      if (!known) view.q = rotation(view.bones, target)
    }
    let found
    for (let step = 0; step < 60; step++) {
      target = vectors(found = joints(used))
      for (const view of known ? used : used.slice(1)) refine(view, target)
    }
    if (!known) {
      const level = upright(used)
      for (const view of used) view.q = turn(level, view.q)
    }
    target = vectors(found = joints(used))

    const pose = { points: {}, world: Array.from({ length: 33 }, () => [0, 0, 0]), aspect: 1 }
    for (const [id, p] of found) { pose.world[id] = flip(p); pose.points[id] = flip(p) }
    // Hands: one photo for each, where the palm faces the camera and is large and visible. On a side view the
    // detector often takes one hand for the other, so the hand must also sit on its wrist and continue the merged arm.
    for (const [side, wrist] of [['left', 15], ['right', 16]]) {
      const view = best(used, ({ data, visibility, q }) => {
        const hand = data[side], flat = data[side + '2']
        if (!hand) return 0
        const palm = unit(cross(sub(hand[5], hand[0]), sub(hand[17], hand[0]))), size = Math.hypot((flat[9][0] - flat[0][0]) * data.aspect, flat[9][1] - flat[0][1])
        const near = data.points[wrist], gap = near ? Math.hypot((flat[0][0] - near[0]) * data.aspect, flat[0][1] - near[1]) / (size + .02) : 1
        const [at, pinky, index] = [wrist, wrist + 2, wrist + 4].map(i => found.get(i)), agrees = (v, a, b) => dot(unit(v), rotate(q, flip(unit(sub(hand[b], hand[a])))))
        const along = at && pinky && index ? agrees(sub(mix(pinky, index, .5), at), 0, 9) : .5
        if (along < .4 || pinky && index && agrees(sub(index, pinky), 17, 5) < 0) return 0
        return (visibility?.[wrist] ?? 1) * (.3 + Math.abs(palm[2])) * Math.min(1, size / .06) * along * along / (1 + gap * gap)
      })
      if (view) pose[side] = view.data[side].map(p => flip(rotate(view.q, flip(p))))
    }
    // Face: the photo closest to full face. A close-up without a body can still give the expression.
    const straight = v => 2 - Math.hypot(v.data.head?.[0] ?? 0, v.data.head?.[1] ?? 1), face = best(all, v => v.data.expr ? straight(v) : 0)
    // From behind the detector still reports a head, as if it faced the camera: check where the chest faces.
    const chest = unit(cross(sub(found.get(11), found.get(12)), found.has(23) && found.has(24) ? sub(mix(found.get(11), found.get(12), .5), mix(found.get(23), found.get(24), .5)) : Y))
    const head = best(used, v => v.data.head ? straight(v) * (v.data.expr ? 1.2 : 1) * Math.max(.01, dot(chest, rotate(v.q, Z)) + .3) : 0)
    if (face) {
      pose.expr = face.data.expr; if (face.data.face) pose.face = face.data.face
      // analyze() drops a gaze that no eyes can have: another photo may show it.
      const gaze = looks(pose.expr) ? null : best(all, v => looks(v.data.expr) ? straight(v) : 0)
      if (gaze) pose.expr = { ...pose.expr, ...Object.fromEntries(Object.entries(gaze.data.expr).filter(([k]) => k.startsWith('eyeLook'))) }
    }
    if (head) pose.head = turnHead(head.data.head, head.q)
    // Photos from about the same side repeat each other's errors of depth. From different sides they measure it.
    const ways = used.map(v => rotate(v.q, Z))
    if (ways.some(a => ways.some(b => dot(a, b) < Math.cos(25 / DEGREES)))) {
      pose.depth = true
      pose.lean = true // apart from depth, so that poses saved before the hips could lean stay as they were
      if ([7, 8, 11, 12].every(i => found.has(i))) pose.neck = unit(sub(mix(found.get(7), found.get(8), .5), mix(found.get(11), found.get(12), .5)))
    }
    return { pose, views: all.map(v => {
      if (!used.includes(v)) return null
      const [x, y, z] = rotate(v.q, Z), [x0, , z0] = known ? Z : rotate(used[0].q, Z), yaw = Math.round((Math.atan2(x, z) - Math.atan2(x0, z0)) * DEGREES)
      return { yaw: yaw > 180 ? yaw - 360 : yaw <= -180 ? yaw + 360 : yaw, pitch: Math.round(Math.asin(clamp(y, -1, 1)) * DEGREES), mismatch: Math.round(mismatch(v, target)) }
    }) }
  }
  /** Least squares over whole-degree controls within their limits, by Levenberg–Marquardt. */
  function descend(v, limits, residuals) {
    const cost = r => r.reduce((a, x) => a + x * x, 0)
    let r = residuals(v), c = cost(r), damping = 1
    for (let step = 0; step < 45; step++) {
      const J = v.map((x, i) => { const w = [...v], h = x + 1 > limits[i][1] ? -1 : 1; w[i] += h; const q = residuals(w); return q.map((y, k) => (y - r[k]) / h) })
      const g = J.map(j => -j.reduce((a, x, k) => a + x * r[k], 0)), H = J.map(a => J.map(b => a.reduce((t, x, k) => t + x * b[k], 0)))
      let better = false
      for (let tries = 0; tries < 6 && !better; tries++) {
        const d = linear(H.map((row, i) => row.map((x, k) => i === k ? x * (1 + damping) + 1e-6 : x)), g.map(x => [x])).flat()
        const w = v.map((x, i) => clamp(x + clamp(d[i], -25, 25), ...limits[i])), q = residuals(w), n = cost(q)
        if (n < c - 1e-7) { better = c - n > 1e-4 * c; v = w; r = q; c = n; damping = Math.max(.01, damping / 4); break }
        damping *= 5
      }
      if (!better) break
    }
    return { v: v.map(Math.round), c }
  }

  return { merge, linear, descend }
})()
