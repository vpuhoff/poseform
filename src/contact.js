// Where parts of the model run into each other, and an arm that reaches for a place on the body.
// A classic script injected after bridge.js; it adds its functions to window.__poseform.
Object.assign(window.__poseform, (() => {
  const CM = 100, FINGERS = digits.join('|')
  const HAND = new RegExp(`^[LR]_(Hand|(${FINGERS})\\d)`), FOREARM = /^[LR]_Forearm/, ARM = new RegExp(`^[LR]_(UpperArm|Forearm|Hand|(${FINGERS})\\d)`), LEG = /^[LR]_(Thigh|Calf|Foot|Toe)/, SHIN = /^[LR]_(Calf|Foot|Toe)/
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

  /** Generalised winding number: about 1 inside a surface and 0 outside, also when it has holes. */
  function inside(points, triangles, where = at) {
    const d = drawData, low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity]
    for (const i of triangles) for (let k = 0; k < 3; k++) { const v = d[i * 8 + k]; if (v < low[k]) low[k] = v; if (v > high[k]) high[k] = v }
    return points.filter(p => {
      const [x, y, z] = where(p)
      if (x < low[0] || y < low[1] || z < low[2] || x > high[0] || y > high[1] || z > high[2]) return false
      let sum = 0
      for (let t = 0; t < triangles.length; t += 3) {
        const i = triangles[t] * 8, j = triangles[t + 1] * 8, k = triangles[t + 2] * 8
        const ax = d[i] - x, ay = d[i + 1] - y, az = d[i + 2] - z, bx = d[j] - x, by = d[j + 1] - y, bz = d[j + 2] - z, cx = d[k] - x, cy = d[k + 1] - y, cz = d[k + 2] - z
        const la = Math.sqrt(ax * ax + ay * ay + az * az), lb = Math.sqrt(bx * bx + by * by + bz * bz), lc = Math.sqrt(cx * cx + cy * cy + cz * cz)
        sum += Math.atan2(ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx),
          la * lb * lc + (ax * bx + ay * by + az * bz) * lc + (bx * cx + by * cy + bz * cz) * la + (cx * ax + cy * ay + cz * az) * lb)
      }
      return Math.abs(sum) / (2 * Math.PI) > .5
    })
  }

  function nearest(p, vertices) {
    let best = -1, distance = Infinity
    for (const i of vertices) { const o = i * 8, x = drawData[o] - p[0], y = drawData[o + 1] - p[1], z = drawData[o + 2] - p[2], s = x * x + y * y + z * z; if (s < distance) { distance = s; best = i } }
    return { i: best, distance: Math.sqrt(distance) }
  }

  const PAIRS = ['L', 'R'].flatMap(s => {
    const own = r => b => b.startsWith(s + '_') && r.test(b), other = r => b => !b.startsWith(s + '_') && r.test(b)
    return [[s + ' кисть', own(HAND), body, 'тело или одежда'], [s + ' предплечье', own(FOREARM), body, 'тело или одежда'], [s + ' кисть', own(HAND), other(ARM), 'другая рука'], ...(s === 'L' ? [['L голень и стопа', own(SHIN), other(LEG), 'другая нога']] : [])]
  })

  // To the model's left, up, forward.
  const WAYS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0], [.7, 0, .7], [-.7, 0, .7], [.7, 0, -.7], [-.7, 0, -.7]]
  /** The shortest shift, of those tried, that frees the part; null if none does. */
  function wayOut(all, triangles) {
    const points = all.filter((_, i) => i % Math.ceil(all.length / 24) === 0), turned = axis(Y, facing())
    for (const size of [.02, .04, .07, .11, .16]) {
      const left = WAYS.map(way => { const shift = rotate(turned, mul(way, size)); return { way, count: inside(points, triangles, i => add(at(i), shift)).length } }).sort((a, b) => a.count - b.count)[0]
      if (left.count <= 1) return mul(left.way, size * CM)
    }
    return null
  }

  /** Parts that are inside others: how much of the part, how deep and, if asked, which way is out. */
  function intersections(only, exits = true) {
    const m = mesh(), out = []
    for (const [part, moving, obstacle, into] of PAIRS) {
      if (only && !part.startsWith(only + ' ')) continue
      const all = m.vertices(moving), points = all.filter((_, i) => i % Math.ceil(all.length / 260) === 0), triangles = m.triangles(obstacle), found = inside(points, triangles)
      if (!found.length) continue
      const surface = m.vertices(obstacle), deepest = found.map(p => nearest(at(p), surface)).reduce((a, b) => b.distance > a.distance ? b : a)
      out.push({ part, into, near: m.bone[deepest.i], share: found.length / points.length, depth: deepest.distance * CM, way: exits && deepest.distance * CM >= .7 ? wayOut(all, triangles) : null })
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

  /** The controls of an arm and where its joints are. */
  function armOf(side) {
    const own = n => side + '_' + n, floor = ground, rest = (a, b) => unit(sub(B[own(b)].rest, B[own(a)].rest))
    const ids = ['arm_lift', 'arm_forward', 'arm_roll', 'elbow_bend', 'elbow_twist', 'palm_bend', 'palm_side'].map(k => k.replace('_', `_${side}_`))
    return { ids, limits: __poseform.limits(ids), start: ids.map(id => state[id]), set: v => ids.forEach((id, i) => { state[id] = v[i] }), pos: name => sub(B[own(name)].pos, [0, floor, 0]),
      palmRest: mul(unit(cross(rest('Hand', 'Mid0'), rest('Pinky0', 'Index0'))), side === 'L' ? 1 : -1) }
  }

  /** A function that gives the distance to these parts, negative inside: from the nearest vertex along the way it faces. */
  function clearanceFrom(centre, parts) {
    // Only what is visible counts: a shirt under a jacket would let the hand slip between them.
    const m = mesh(), near = [], shell = []
    for (const [n, i] of m.vertices(parts).entries()) { const close = Math.hypot(...sub(at(i), centre)) < .3; if (close && n % 2 === 0) near.push(i); else if (!close && n % 3 === 0) shell.push(i) }
    const hidden = new Set(inside(near, m.triangles(parts), i => add(at(i), mul(normalAt(i), .006))))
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
    const { ids, limits, start, set, pos, palmRest } = armOf(side), wholeModel = model
    function arm() {
      const hand = pos('Hand'), palmWay = rotate(B[own('Hand')].q, palmRest), middle = mix(hand, pos('Mid0'), .6)
      return { hand, palmWay, touch: add(middle, mul(palmWay, palm === 'out' ? -.013 : .013)) }
    }
    let spare = 0 // extra distance to the body for a second attempt
    function residuals(v) {
      set(v); solve()
      const { hand, palmWay, touch } = arm(), elbow = pos('Forearm'), shoulder = pos('UpperArm'), r = mul(sub(touch, add(point, mul(normal, .004 + spare / 2))), CM)
      if (palm !== 'keep') r.push(...mul(palm === 'out' ? sub(palmWay, normal) : add(palmWay, normal), 5))
      for (const [p, room] of [[elbow, .05], [mix(elbow, hand, .5), .045], [hand, .025], [pos('Mid0'), .012], [pos('Mid2'), .01], [pos('Index2'), .01], [pos('Pinky2'), .01], [pos('Thumb2'), .008]]) r.push(Math.max(0, room + spare - clearance(p)) * CM * .8)
      r.push(Math.max(0, angleBetween(sub(elbow, shoulder), sub(hand, elbow)) - 140) * .3, Math.max(0, angleBetween(sub(hand, elbow), sub(pos('Mid0'), hand)) - 60) * .2)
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
      return { ...t, score: miss ** 2 + t.c / 2 + intersections(side, false).reduce((a, h) => a + h.share * h.depth * 25, 0) }
    }).sort((a, b) => a.score - b.score)
    const shifts = [[0, 0, 0, 0], [0, -50, 0, 40], [0, 50, 0, 60], [40, 0, 0, 60], [40, -50, 60, 70], [40, -50, -60, 70], [30, 60, 60, 80], [30, 60, -60, 80]]
    const tries = search(shifts.map(d => start.map((x, i) => clamp(x + (d[i] ?? 0), ...limits[i]))))
    let judged = judge(tries.filter((t, i) => i < 3 && t.c < tries[0].c * 3 + 20))
    for (spare of [.01, .02]) {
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

  return { intersections, placeHand, resolveIntersections, footContact }
})())
