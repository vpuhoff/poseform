// Where parts of the model run into each other, and an arm that reaches for a place on the body.
// A classic script injected after bridge.js; it adds its functions to window.__poseform.
Object.assign(window.__poseform, (() => {
  const CM = 100, FINGERS = digits.join('|')
  const HAND = new RegExp(`^[LR]_(Hand|(${FINGERS})\\d)`), FOREARM = /^[LR]_Forearm/, ARM = new RegExp(`^[LR]_(UpperArm|Forearm|Hand|(${FINGERS})\\d)`), LEG = /^[LR]_(Thigh|Calf|Foot|Toe)/, THIGH = /^[LR]_Thigh/, SHIN = /^[LR]_(Calf|Foot|Toe)/
  const THIN = /hair|earring|necklace|nail|lash|glasses|hat/i // loose shells, not a volume

  let cache = {}
  /** Which bone moves each vertex most, and lists of vertices and triangles by body part. */
  function mesh() {
    if (cache.model === model) return cache
    const bone = model.map(({ skin }) => { let top = 0; for (let j = 2; j < skin.length; j += 2) if (skin[j + 1] > skin[top + 1]) top = j; return rig[skin[top]].name })
    const solid = model.map(v => !THIN.test(v.group ?? ''))
    return cache = { model, bone, solid, vertices: test => bone.flatMap((b, i) => solid[i] && test(b) ? [i] : []),
      triangles: test => { const out = []; for (let t = 0; t < indices.length; t += 3) if ([0, 1, 2].every(k => solid[indices[t + k]] && test(bone[indices[t + k]]))) out.push(indices[t], indices[t + 1], indices[t + 2]); return Int32Array.from(out) } }
  }
  const at = i => [drawData[i * 8], drawData[i * 8 + 1], drawData[i * 8 + 2]], normalAt = i => [drawData[i * 8 + 3], drawData[i * 8 + 4], drawData[i * 8 + 5]]
  const body = b => !ARM.test(b)
  const facing = () => { const f = rotate(B.Spine2.q, Z); return Math.atan2(f[0], f[2]) }

  /**
   * A test whether a point is inside a surface: the generalised winding number, about 1 inside and 0 outside, also when there are holes.
   * Triangles far from the point count as groups. The surface is copied, so the pose may change afterwards.
   */
  function insideOf(triangles, size = .04) {
    const groups = new Map()
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [at(triangles[t]), at(triangles[t + 1]), at(triangles[t + 2])], middle = mul(add(add(a, b), c), 1 / 3), key = middle.map(x => Math.floor(x / size)).join()
      if (!groups.has(key)) groups.set(key, { list: [], area: [0, 0, 0], sum: [0, 0, 0], weight: 0 })
      const g = groups.get(key), area = mul(cross(sub(b, a), sub(c, a)), .5), weight = Math.hypot(...area)
      g.list.push(...a, ...b, ...c); g.area = add(g.area, area); g.sum = add(g.sum, mul(middle, weight)); g.weight += weight
    }
    const all = [...groups.values()].filter(g => g.weight).map(g => {
      const centre = mul(g.sum, 1 / g.weight)
      let radius = 0
      for (let i = 0; i < g.list.length; i += 3) radius = Math.max(radius, Math.hypot(g.list[i] - centre[0], g.list[i + 1] - centre[1], g.list[i + 2] - centre[2]))
      return { d: Float64Array.from(g.list), area: g.area, centre, far: (radius * 2.5) ** 2 }
    })
    return ([x, y, z]) => {
      let sum = 0
      for (const { d, area, centre, far } of all) {
        const gx = centre[0] - x, gy = centre[1] - y, gz = centre[2] - z, away = gx * gx + gy * gy + gz * gz
        if (away > far) { sum += (area[0] * gx + area[1] * gy + area[2] * gz) / (2 * away * Math.sqrt(away)); continue }
        for (let i = 0; i < d.length; i += 9) {
          const ax = d[i] - x, ay = d[i + 1] - y, az = d[i + 2] - z, bx = d[i + 3] - x, by = d[i + 4] - y, bz = d[i + 5] - z, cx = d[i + 6] - x, cy = d[i + 7] - y, cz = d[i + 8] - z
          const la = Math.sqrt(ax * ax + ay * ay + az * az), lb = Math.sqrt(bx * bx + by * by + bz * bz), lc = Math.sqrt(cx * cx + cy * cy + cz * cz)
          sum += Math.atan2(ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx),
            la * lb * lc + (ax * bx + ay * by + az * bz) * lc + (bx * cx + by * cy + bz * cz) * la + (cx * ax + cy * ay + cz * az) * lb)
        }
      }
      return Math.abs(sum) / (2 * Math.PI) > .5
    }
  }

  function nearest(p, vertices) {
    let best = -1, distance = Infinity
    for (const i of vertices) { const o = i * 8, x = drawData[o] - p[0], y = drawData[o + 1] - p[1], z = drawData[o + 2] - p[2], s = x * x + y * y + z * z; if (s < distance) { distance = s; best = i } }
    return { i: best, distance: Math.sqrt(distance) }
  }

  /** Weights of the corners at the point of a triangle nearest to p. */
  function closestOn(p, [a, b, c]) {
    const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a), d1 = dot(ab, ap), d2 = dot(ac, ap)
    if (d1 <= 0 && d2 <= 0) return [1, 0, 0]
    const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp)
    if (d3 >= 0 && d4 <= d3) return [0, 1, 0]
    const vc = d1 * d4 - d3 * d2
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return [1 - v, v, 0] }
    const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp)
    if (d6 >= 0 && d5 <= d6) return [0, 0, 1]
    const vb = d5 * d2 - d1 * d6
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return [1 - w, 0, w] }
    const va = d3 * d6 - d5 * d4
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + d5 - d6); return [0, 1 - w, w] }
    const sum = va + vb + vc
    return [va / sum, vb / sum, vc / sum]
  }

  /** A function that gives the distance from a point to a still surface: exact, because on a coarse mesh the nearest vertex can be centimetres away. */
  function distanceTo(triangles) {
    const count = triangles.length / 3, corners = [], balls = new Float64Array(count * 4), away = new Float64Array(count)
    for (let t = 0; t < count; t++) {
      const c = [0, 1, 2].map(k => at(triangles[t * 3 + k])), centre = mul(c.reduce(add), 1 / 3)
      corners.push(c); balls.set([...centre, Math.max(...c.map(v => Math.hypot(...sub(v, centre))))], t * 4)
    }
    return ([px, py, pz]) => {
      let best = Infinity
      for (let t = 0, o = 0; t < count; t++, o += 4) {
        const x = balls[o] - px, y = balls[o + 1] - py, z = balls[o + 2] - pz, d = Math.sqrt(x * x + y * y + z * z)
        away[t] = d - balls[o + 3]
        if (d < best) best = d // the centre is a point of the surface too
      }
      for (let t = 0; t < count; t++) if (away[t] < best) {
        const c = corners[t], w = closestOn([px, py, pz], c)
        best = Math.min(best, Math.hypot(...[px, py, pz].map((v, k) => c[0][k] * w[0] + c[1][k] * w[1] + c[2][k] * w[2] - v)))
      }
      return best
    }
  }

  const PAIRS = ['L', 'R'].flatMap(s => {
    const own = r => b => b.startsWith(s + '_') && r.test(b), other = r => b => !b.startsWith(s + '_') && r.test(b)
    return [[s + ' кисть', own(HAND), body, 'тело или одежда'], [s + ' предплечье', own(FOREARM), body, 'тело или одежда'], [s + ' кисть', own(HAND), other(ARM), 'другая рука'],
      // A shin deep inside a thigh leaves no vertex of the thigh in it, so both shins are looked at.
      ...(s === 'L' ? [['L голень и стопа', own(SHIN), other(LEG), 'другая нога'], ['L бедро', own(THIGH), other(LEG), 'другая нога']] : [['R голень и стопа', own(SHIN), other(THIGH), 'другая нога']])]
  })

  // To the model's left, up, forward.
  const WAYS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0], [.7, 0, .7], [-.7, 0, .7], [.7, 0, -.7], [-.7, 0, -.7]]
  /** The shortest shift, of those tried, that frees the part; null if none does. */
  function wayOut(all, within) {
    const points = all.filter((_, i) => i % Math.ceil(all.length / 24) === 0), turned = axis(Y, facing())
    for (const size of [.02, .04, .07, .11, .16]) {
      const left = WAYS.map(way => { const shift = rotate(turned, mul(way, size)); return { way, count: points.filter(i => within(add(at(i), shift))).length } }).sort((a, b) => a.count - b.count)[0]
      if (left.count <= 1) return mul(left.way, size * CM)
    }
    return null
  }

  /** Thighs are soft and press flat against each other: in a pose from a photo they overlap by 1.5 cm. */
  const SOFT = 2
  /** Parts that are inside others: how much of the part, how deep and, if asked, which way is out. only: one arm. */
  function intersections(only, exits = true) {
    const m = mesh(), out = []
    for (const [part, moving, obstacle, into] of PAIRS) {
      if (only && !new RegExp(`^${only} (кисть|предплечье)`).test(part)) continue
      const all = m.vertices(moving), points = all.filter((_, i) => i % Math.ceil(all.length / 260) === 0), triangles = m.triangles(obstacle), within = insideOf(triangles), found = points.filter(i => within(at(i)))
      if (!found.length) continue
      const distance = distanceTo(triangles), deepest = found.map(i => ({ i, distance: distance(at(i)) })).reduce((a, b) => b.distance > a.distance ? b : a), near = nearest(at(deepest.i), m.vertices(obstacle)).i
      const soft = part.endsWith('бедро'), size = { share: found.length / points.length, depth: deepest.distance * CM }
      if (soft && (size.depth < SOFT || !matters(size))) continue // a little of a skirt is inside the other leg at every step
      out.push({ part, into, near: m.bone[near], ...size, matters: matters(size) && (!soft || size.depth >= SOFT * 1.5), way: exits && size.depth >= .7 ? wayOut(all, within) : null })
    }
    return out
  }

  // ---------- Reaching ----------
  // Bone, shift from it, and the direction in which to look for the surface; x points to the side of the hand.
  const PLACES = {
    lower_back: ['Spine0', [.04, 0, 0], [0, 0, -1]], upper_back: ['Spine1', [.05, .05, 0], [0, 0, -1]], hip: ['Pelvis', [0, .03, 0], [1, 0, 0]], hip_front: ['Pelvis', [0, .02, 0], [.6, 0, .8]], hip_back: ['Pelvis', [0, -.04, 0], [.45, 0, -.9]],
    belly: ['Spine0', [0, .02, 0], [0, 0, 1]], chest: ['Spine2', [0, -.03, 0], [0, 0, 1]], opposite_chest: ['Spine2', [-.09, 0, 0], [0, 0, 1]], thigh: ['Thigh', [0, -.08, 0], [.25, 0, 1]],
    neck_back: ['Neck', [0, .03, 0], [0, 0, -1]], head_back: ['Head', [0, .1, 0], [0, 0, -1]], cheek: ['Head', [0, .02, 0], [.75, 0, .65]], chin: ['Head', [0, -.02, 0], [0, -.35, 1]], forehead: ['Head', [0, .11, 0], [0, 0, 1]],
  }

  /** The outermost point of the body along a ray, with the direction the surface faces. */
  function surfaceAlong(from, way) {
    const t = mesh().triangles(body), hits = []
    for (let k = 0; k < t.length; k += 3) {
      const [a, b, c] = [at(t[k]), at(t[k + 1]), at(t[k + 2])], e = sub(b, a), f = sub(c, a), p = cross(way, f), det = dot(e, p)
      if (Math.abs(det) < 1e-12) continue
      const s = sub(from, a), u = dot(s, p) / det, q = cross(s, e), v = dot(way, q) / det, far = dot(f, q) / det
      if (u >= 0 && v >= 0 && u + v <= 1 && far > 0 && far < .4) hits.push({ far, normal: [0, 1, 2].map(i => normalAt(t[k + i])).reduce(add) })
    }
    if (!hits.length) return null
    const hit = hits.reduce((a, b) => b.far > a.far ? b : a), normal = unit(hit.normal)
    return { point: add(from, mul(way, hit.far)), normal: dot(normal, way) > .2 ? normal : way }
  }

  const joint = name => sub(B[name].pos, [0, ground, 0])
  const angleBetween = (a, b) => Math.acos(clamp(dot(unit(a), unit(b)), -1, 1)) / RAD

  /** To get the hand behind the head a person raises the shoulder too. */
  const HIGH = new Set(['neck_back', 'head_back'])

  /** The controls of an arm and where its joints are. */
  function armOf(side, collar = false) {
    const own = n => side + '_' + n, floor = ground, rest = (a, b) => unit(sub(B[own(b)].rest, B[own(a)].rest))
    const ids = ['arm_lift', 'arm_forward', 'arm_roll', 'elbow_bend', 'elbow_twist', 'palm_bend', 'palm_side', ...(collar ? ['collar_lift', 'collar_forward'] : [])].map(k => k.replace('_', `_${side}_`))
    return { ids, limits: __poseform.limits(ids), start: ids.map(id => state[id]), set: v => ids.forEach((id, i) => { state[id] = v[i] }), pos: name => sub(B[own(name)].pos, [0, floor, 0]),
      palmRest: mul(unit(cross(rest('Hand', 'Mid0'), rest('Pinky0', 'Index0'))), side === 'L' ? 1 : -1) }
  }

  /** A function that gives the distance to these parts, negative inside: from the nearest vertex along the way it faces. */
  function clearanceFrom(centre, parts) {
    // Only what is visible counts: a shirt under a jacket would let the hand slip between them.
    const m = mesh(), near = [], shell = []
    for (const [n, i] of m.vertices(parts).entries()) { const close = Math.hypot(...sub(at(i), centre)) < .3; if (close && n % 2 === 0) near.push(i); else if (!close && n % 3 === 0) shell.push(i) }
    const within = insideOf(m.triangles(parts)), hidden = new Set(near.filter(i => within(add(at(i), mul(normalAt(i), .006)))))
    shell.push(...near.filter(i => !hidden.has(i)))
    const shellAt = shell.map(at), shellNormal = shell.map(normalAt)
    return p => { let best = 0, d = Infinity; for (let i = 0; i < shellAt.length; i++) { const q = shellAt[i], x = p[0] - q[0], y = p[1] - q[1], z = p[2] - q[2], n = x * x + y * y + z * z; if (n < d) { d = n; best = i } } return dot(sub(p, shellAt[best]), shellNormal[best]) }
  }

  /**
   * Finds the arm controls that bring the palm to a place. Only ordinary controls change, so the result can be edited further.
   * target: a name from PLACES or { bone, offset } in centimetres along the axes of the bone (to the model's left, up, forward).
   */
  function placeHand(side, target, palm) {
    const s = side === 'L' ? 1 : -1, m = mesh(), own = n => side + '_' + n
    let point, normal
    if (typeof target === 'string') {
      let [bone, shift, way] = PLACES[target]
      if (!B[bone]) bone = own(bone)
      const put = ([x, y, z]) => rotate(B[bone].q, [x * s, y, z]), hit = surfaceAlong(add(joint(bone), put(shift)), unit(put(way)))
      if (!hit) throw Error(`На этой модели не нашлась поверхность для ${target}`)
      point = hit.point; normal = hit.normal
    } else {
      if (!B[target.bone]) throw Error(`Нет кости ${target.bone}. Есть: ${rig.map(b => b.name).filter(n => !n.startsWith('CAS_')).join(', ')}`)
      point = add(joint(target.bone), rotate(B[target.bone].q, mul(target.offset, 1 / CM)))
      normal = normalAt(nearest(point, m.vertices(body)).i)
    }

    const clearance = clearanceFrom(point, body)
    const { ids, limits, start, set, pos, palmRest } = armOf(side, HIGH.has(target)), wholeModel = model, strain = __poseform.armStrain(side)
    function arm() {
      const hand = pos('Hand'), palmWay = rotate(B[own('Hand')].q, palmRest), middle = mix(hand, pos('Mid0'), .6)
      return { hand, palmWay, touch: add(middle, mul(palmWay, palm === 'out' ? -.013 : .013)) }
    }
    let spare = 0 // extra distance to the body for a second attempt
    function residuals(v) {
      set(v); solve()
      const { hand, palmWay, touch } = arm(), elbow = pos('Forearm'), shoulder = pos('UpperArm'), r = mul(sub(touch, add(point, mul(normal, .004 + spare / 2))), CM)
      if (palm !== 'keep') r.push(...mul(palm === 'out' ? sub(palmWay, normal) : add(palmWay, normal), 5))
      for (const [p, room] of [[elbow, .05], [mix(elbow, hand, .5), .045], [hand, .025], [pos('Mid0'), .012], [pos('Mid2'), .01], [pos('Index2'), .01], [pos('Pinky2'), .01], [pos('Thumb2'), .008]]) r.push(Math.max(0, room + spare - clearance(p)) * CM * (HIGH.has(target) ? 1.6 : .8))
      r.push(Math.max(0, angleBetween(sub(elbow, shoulder), sub(hand, elbow)) - 140) * .3, Math.max(0, angleBetween(sub(hand, elbow), sub(pos('Mid0'), hand)) - 60) * .2)
      r.push(...strain().map(over => over * .3)) // a joint past its limit is worse than a palm that lies a little askew
      v.forEach((x, i) => r.push((x - start[i]) * .02))
      return r
    }
    /** solve() without the mesh moves only the bones, which is much faster. */
    const search = starts => {
      try { model = []; return starts.map(v => __views.descend(v, limits, residuals)).sort((a, b) => a.c - b.c) } finally { model = wholeModel; set(start); drawData = solve() }
    }
    // The search knows the arm as a few points; the finished candidates are checked with the whole hand.
    const judge = list => list.map(t => {
      set(t.v); drawData = solve()
      const { touch } = arm(), miss = Math.hypot(...sub(touch, add(point, mul(normal, .004)))) * CM
      return { ...t, score: miss ** 2 + t.c / 2 + intersections(side, false).reduce((a, h) => a + h.share * h.depth * 25 + (matters(h) ? 3 : 0), 0) + strain().reduce((a, over) => a + over * .5, 0) }
    }).sort((a, b) => a.score - b.score)
    const shifts = [[0, 0, 0, 0], [0, -50, 0, 40], [0, 50, 0, 60], [40, 0, 0, 60], [40, -50, 60, 70], [40, -50, -60, 70], [30, 60, 60, 80], [30, 60, -60, 80], ...(/_back$/.test(target) && !HIGH.has(target) ? [[-90, -50, -35, 95, -60]] : [])] // the last one is already behind the back
    const tries = search(shifts.map(d => start.map((x, i) => clamp(x + (d[i] ?? 0), ...limits[i]))))
    let judged = judge(tries.filter((t, i) => i < 3 && t.c < tries[0].c * 3 + 20))
    for (spare of [.01, .02, .035]) {
      if (judged[0].score - judged[0].c / 2 < 3) break
      judged = [...judged, ...judge(search([judged[0].v]))].sort((a, b) => a.score - b.score)
    }
    set(start); drawData = solve()
    __poseform.apply(Object.fromEntries(ids.map((id, i) => [id, judged[0].v[i]])))
    const now = arm()
    return { miss: Math.hypot(...sub(now.touch, add(point, mul(normal, .004)))) * CM, changed: Object.fromEntries(ids.map((id, i) => [id, judged[0].v[i]]).filter(([, v], i) => v !== start[i])), clash: intersections(side) }
  }

  /** A touch of a fingertip is not worth moving an arm for. */
  const matters = c => c.depth >= .7 && c.share > .03
  const weight = list => list.filter(matters).reduce((a, c) => a + c.share * c.depth, 0)

  /** Frees one arm with the smallest change found; leaves the state changed, without a step of history. */
  function free(side) {
    const before = intersections(side)
    if (!before.some(matters)) return null
    const { ids, limits, start, set, pos, palmRest } = armOf(side), wholeModel = model
    const parts = b => body(b) || !b.startsWith(side + '_'), clearance = clearanceFrom(pos('Hand'), parts)
    const look = () => { const hand = pos('Hand'), elbow = pos('Forearm'); return { hand, elbow, palmWay: rotate(B[side + '_Hand'].q, palmRest), bones: [sub(elbow, pos('UpperArm')), sub(hand, elbow), sub(pos('Mid0'), hand)].map(unit) } }
    const old = look(), out = before.find(c => c.part.endsWith('кисть') && c.way)?.way, pull = out ? rotate(axis(Y, facing()), mul(out, 1 / CM)) : null
    let spare = 0, goal = old.hand, hold = .35
    const residuals = v => {
      set(v); solve()
      const now = look(), hand = now.hand, r = [...mul(sub(hand, goal), CM * hold), ...mul(sub(now.elbow, old.elbow), CM * .25), ...mul(sub(now.palmWay, old.palmWay), 3), ...mul(sub(now.bones[2], old.bones[2]), 3)]
      for (const [p, room] of [[now.elbow, .05], [mix(now.elbow, hand, .5), .045], [hand, .025], ...['Mid0', 'Mid1', 'Mid2', 'Index2', 'Ring2', 'Pinky1', 'Pinky2', 'Thumb2'].map(n => [pos(n), .011])]) r.push(Math.max(0, room + spare - clearance(p)) * CM * .8)
      r.push(Math.max(0, angleBetween(now.bones[0], now.bones[1]) - 140) * .3)
      v.forEach((x, i) => r.push((x - start[i]) * .02))
      return r
    }
    const tried = []
    const attempt = () => {
      let found
      try { model = []; found = __views.descend(start, limits, residuals).v } finally { model = wholeModel }
      set(found); drawData = solve()
      const now = look(), turned = now.bones.map((b, i) => angleBetween(b, old.bones[i])), left = weight(intersections(side, false))
      tried.push({ v: found, turned, left, change: Math.max(...turned) + (turned[0] + turned[1] + turned[2]) / 3 })
      set(start); drawData = solve()
      return left === 0
    }
    for (spare of [-.015, 0, .015, .03, .045]) if (attempt()) break
    if (pull) for (const part of [.6, 1, 1.3]) { goal = add(old.hand, mul(pull, part)); hold = 1.2; spare = -.015; if (attempt()) break }
    // Free is what matters first, then how little the arm moved.
    const best = tried.sort((a, b) => (a.left > 0) - (b.left > 0) || (a.left ? a.left * 20 + a.change - b.left * 20 - b.change : a.change - b.change))[0]
    if (best.left >= weight(before)) return { side, turned: [0, 0, 0], changed: {} }
    set(best.v)
    drawData = solve()
    return { side, turned: best.turned, changed: Object.fromEntries(ids.map((id, i) => [id, best.v[i]]).filter(([, v], i) => v !== start[i])) }
  }

  function resolveIntersections(sides) {
    const before = intersections(), saved = { ...state }
    let arms
    try { arms = sides.map(free).filter(Boolean) } finally { Object.assign(state, saved); drawData = solve() }
    const changed = Object.assign({}, ...arms.map(a => a.changed))
    if (Object.keys(changed).length) __poseform.apply(changed)
    return { before, after: intersections(), arms }
  }

  // ---------- Pressing a hand that is almost there ----------
  /** Signed distance to the visible surface of the body near a point, in metres: negative inside. What lies under clothes does not count. */
  function surfaceNear(centre, radius) {
    const m = mesh(), all = m.triangles(body), within = insideOf(all), near = []
    const visible = new Set(m.vertices(body).filter(i => Math.hypot(...sub(at(i), centre)) < radius && !within(add(at(i), mul(unit(normalAt(i)), .006)))))
    for (let t = 0; t < all.length; t += 3) if (visible.has(all[t]) && visible.has(all[t + 1]) && visible.has(all[t + 2])) near.push(all[t], all[t + 1], all[t + 2])
    const distance = distanceTo(near)
    return { exact: p => distance(p) * (within(p) ? -1 : 1), quick: gridOf(distance, within) }
  }

  /**
   * The signed distance read from a grid that is filled where the search looks: the search asks for it a million times.
   * Next to a node farther from the surface than one cell the side is the same, so the slow test of the side is rarely needed.
   */
  function gridOf(distance, within, cell = .006) {
    const known = new Map(), STEPS = [1, -1, 1024, -1024, 1048576, -1048576]
    const node = (x, y, z) => {
      const key = ((x + 512) * 1024 + y + 512) * 1024 + z + 512
      let d = known.get(key)
      if (d !== undefined) return d
      const p = [x * cell, y * cell, z * cell]
      let side = 0
      for (const step of STEPS) { const next = known.get(key + step); if (Math.abs(next) > cell * 1.01) { side = Math.sign(next); break } }
      d = distance(p) * (side || (within(p) ? -1 : 1))
      known.set(key, d)
      return d
    }
    return p => {
      const gx = p[0] / cell, gy = p[1] / cell, gz = p[2] / cell, x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz), u = gx - x, v = gy - y, w = gz - z
      const row = (j, k) => node(x, y + j, z + k) * (1 - u) + node(x + 1, y + j, z + k) * u
      return (row(0, 0) * (1 - v) + row(1, 0) * v) * (1 - w) + (row(0, 1) * (1 - v) + row(1, 1) * v) * w
    }
  }

  /**
   * Closes a small gap between a hand and the body: the arm moves as little as it can, the fingers bend until they lie on the surface.
   * reach: the widest gap to close, in centimetres.
   */
  function pressHand(side, reach) {
    const own = n => side + '_' + n, m = mesh(), arm = armOf(side), { pos, palmRest } = arm, wholeModel = model
    drawData = solve()
    const { exact: surface, quick } = surfaceNear(mix(pos('Hand'), pos('Mid1'), .7), .2 + reach / CM)
    const fingerIds = digits.flatMap((d, i) => (i ? ['base', 'middle', 'tip'] : ['base', 'middle']).map(k => `${d}_${side}_${k}`))
    const ids = [...arm.ids, ...fingerIds], start = ids.map(id => state[id]), hard = __poseform.limits(ids)
    const limits = hard.map(([a, b], i) => i < 7 ? [a, b] : [Math.max(a, Math.min(start[i], start[i] - 50)), Math.min(b, start[i] + 60)])
    const set = v => ids.forEach((id, i) => { state[id] = v[i] })

    // Vertices of the hand ride on their main bone during the search: the bones alone are solved much faster than the mesh.
    const ride = i => { const b = B[m.bone[i]]; return { i, b, p: rotate(undo(b.q), sub(at(i), pos(b.name.slice(2)))), pad: dot(rotate(undo(b.q), normalAt(i)), palmRest) > .3 } }
    const few = (list, n) => list.filter((_, i) => i % Math.ceil(list.length / n) === 0)
    const partOf = test => m.vertices(b => b.startsWith(side + '_') && test.test(b)).map(ride)
    const parts = [['ладонь', /^._Hand$/, 1], ...digits.map((d, i) => [['большой', 'указательный', 'средний', 'безымянный', 'мизинец'][i], new RegExp(`^._${d}[12]`), i ? 2 : .6])]
      .map(([name, test, weight]) => ({ name, weight, all: partOf(test) }))
    const live = r => add(pos(r.b.name.slice(2)), rotate(r.b.q, r.p)), real = r => at(r.i)
    const gapOf = (list, where, distance = surface) => Math.min(...list.map(r => distance(where(r)))) * CM
    const measure = () => Object.fromEntries(parts.map(p => [p.name, gapOf(p.all, real)]))
    const before = measure(), widest = Math.min(...Object.values(before))
    if (!(widest <= reach)) throw Error(`Кисть ${side} дальше ${reach} см от тела${Number.isFinite(widest) ? `: до него ${widest.toFixed(1)} см` : ''}. Сначала подведите её place_hand или регуляторами, либо увеличьте reach`)

    // A hand with its back to the body touches with whatever is nearer; otherwise it is the pads that must lie on it.
    const palmWay = () => rotate(B[own('Hand')].q, palmRest), centre = mix(pos('Hand'), pos('Mid0'), .6)
    const toBody = surface(add(centre, mul(palmWay(), .01))) <= surface(centre) + .002
    for (const p of parts) { const pads = toBody ? p.all.filter(r => r.pad) : p.all; p.touch = few(pads.length ? pads : p.all, 16) }
    const solid = [...parts.flatMap(p => few(p.all, 18)), ...few(partOf(/^._(Thumb|Index|Mid|Ring|Pinky)0/), 30), ...few(partOf(/^._Forearm/), 24)]
    // Vertices of the forearm that were already in the clothes near the elbow are not a reason to move.
    const allowed = solid.map(r => HAND.test(r.b.name) ? 0 : Math.max(0, -surface(live(r))))
    const fingers = digits.slice(1).flatMap(d => [0, 1, 2].map(k => {
      const along = k < 2 ? unit(sub(B[own(d + (k + 1))].rest, B[own(d + k)].rest)) : unit(sub(B[own(d + 2)].rest, B[own(d + 1)].rest))
      return { bone: B[own(d + k)], parent: B[k ? own(d + (k - 1)) : own('Hand')], along, least: [-20, -3, -3][k] }
    }))
    const flex = f => { const d = rotate(undo(f.parent.q), rotate(f.bone.q, f.along)); return Math.atan2(dot(d, palmRest), dot(d, f.along)) / RAD }
    const least = fingers.map(f => Math.min(f.least, flex(f)))
    const look = () => { const hand = pos('Hand'), elbow = pos('Forearm'); return { hand, elbow, palmWay: palmWay(), bones: [sub(elbow, pos('UpperArm')), sub(hand, elbow), sub(pos('Mid0'), hand)].map(unit) } }
    const old = look()

    const residuals = v => {
      set(v); solve()
      const now = look(), r = [...mul(sub(now.hand, old.hand), CM * .12), ...mul(sub(now.elbow, old.elbow), CM * .12), ...mul(sub(now.palmWay, old.palmWay), 1.5), ...mul(sub(now.bones[2], old.bones[2]), 1.5)]
      for (const p of parts) r.push((gapOf(p.touch, live, quick) - .1) * p.weight)
      solid.forEach((p, i) => r.push(Math.max(0, -quick(live(p)) - allowed[i]) * CM * 2))
      fingers.forEach((f, i) => r.push(Math.max(0, least[i] - flex(f)) * .2))
      v.forEach((x, i) => r.push((x - start[i]) * (i < 7 ? .015 : .012)))
      return r
    }
    let best
    try {
      model = []
      const whole = __views.descend(start, limits, residuals).v
      // A whole degree in the shoulder is up to a centimetre at the fingers: the wrist and the fingers take up what rounding left.
      best = [...whole.slice(0, 5), ...__views.descend(whole.slice(5), limits.slice(5), w => residuals([...whole.slice(0, 5), ...w])).v]
    } finally { model = wholeModel; set(start); drawData = solve() }
    const changed = Object.fromEntries(ids.map((id, i) => [id, best[i]]).filter(([, v], i) => v !== start[i]))
    if (Object.keys(changed).length) __poseform.apply(changed)
    const now = look()
    return { side, back: !toBody, before, after: measure(), turned: now.bones.map((b, i) => angleBetween(b, old.bones[i])), moved: Math.hypot(...sub(now.hand, old.hand)) * CM, changed, clash: intersections(side) }
  }

  const TOUCH = .007, SOLE = .012
  const cm = y => y * CM
  /** Lowest y of these vertices, or null if the part has no mesh. */
  function lowY(ids) {
    let y = Infinity
    for (const i of ids) y = Math.min(y, at(i)[1])
    return y === Infinity ? null : y
  }

  /**
   * How each foot meets the floor: gap of the sole mesh, heel and toe, ankle height.
   * Floor is y = 0 after the studio drops the mesh; a raised body keeps a gap.
   */
  function footContact() {
    solve()
    const m = mesh(), feet = []
    let floor = Infinity, support = ''
    for (let i = 0; i < model.length; i++) if (m.solid[i] && at(i)[1] < floor) { floor = at(i)[1]; support = m.bone[i] }
    if (floor === Infinity) floor = 0
    for (const side of ['L', 'R']) {
      const ids = m.vertices(b => b === side + '_Foot' || b === side + '_Toe')
      const ankle = joint(side + '_Foot'), tip = B[side + '_Toe'] ? joint(side + '_Toe') : ankle
      const axis = sub(tip, ankle), span = Math.hypot(...axis) || 1, dir = mul(axis, 1 / span)
      const along = i => dot(sub(at(i), ankle), dir)
      const ts = ids.map(along), lo = Math.min(...ts, 0), hi = Math.max(...ts, span)
      const heelIds = ids.filter(i => along(i) <= lo + (hi - lo) * .4)
      const toeIds = ids.filter(i => along(i) >= lo + (hi - lo) * .6)
      const gap = lowY(ids), heel = lowY(heelIds) ?? gap, toe = lowY(toeIds) ?? gap
      const touch = gap !== null && gap <= TOUCH
      const stance = !touch ? 'air' : heel <= TOUCH && toe <= TOUCH ? 'sole' : toe <= TOUCH && heel > toe + SOLE ? 'toe' : heel <= TOUCH && toe > heel + SOLE ? 'heel' : 'edge'
      feet.push({ side, gap: cm(gap ?? 0), heel: cm(heel ?? 0), toe: cm(toe ?? 0), ankle: cm(ankle[1]), touch, stance, verts: ids.length })
    }
    const planted = feet.filter(f => f.stance === 'sole')
    const hints = feet.flatMap(f => {
      const other = planted.find(p => p.side !== f.side)
      if (!other || f.stance === 'sole') return []
      if (f.ankle <= other.ankle + 2.5) return []
      return [`Лодыжка ${f.side} на ${f.ankle.toFixed(1)} см, у стоящей стопы ${other.ankle.toFixed(1)} см: одними регуляторами стопы подошву не опустить, нужны колено или таз.`]
    })
    return { feet, floor: cm(floor), support, height: state.root__height ?? 0, hints }
  }

  return { intersections, placeHand, resolveIntersections, pressHand, footContact }
})())
