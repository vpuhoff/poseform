// Poses from photos and files on the current model: where the feet point, finished bones, shifts of the face.
// A classic script injected before bridge.js. It extends the app's localAdjust(), so every solve() goes through it.
// It must not touch the page: core.ts runs it in Node.
window.__pose = (() => {
  /** From the ankle to the tip of the toes on the current model at rest. */
  let tips, tipsOf
  function toeTip(side) {
    // The searches in compare.js and contact.js empty the mesh for speed; the feet stay the same.
    if (tipsOf !== model && model.length) { tips = {}; tipsOf = model }
    return tips[side] ??= (() => {
      const foot = [rig.indexOf(B[side + '_Foot']), rig.indexOf(B[side + '_Toe'])], ankle = B[side + '_Foot'].rest
      const points = model.filter(({ skin }) => skin.reduce((s, b, j) => j % 2 || !foot.includes(b) ? s : s + skin[j + 1], 0) > .6).map(p => p.v)
      const front = Math.max(...points.map(p => p[2])), end = points.filter(p => p[2] > front - .015)
      const tip = end.length ? mul(end.reduce(add), 1 / end.length) : B[side + '_Toe'].rest
      return tip[2] - ankle[2] > .05 ? sub(tip, ankle) : sub(B[side + '_Toe'].rest, ankle)
    })()
  }

  // The detector marks the tip of the toes, but the solver points the joint at their base there, which is
  // much lower: the toes ended up raised by about 20°. The built-in example has directions of its own.
  function aimFeet(rot) {
    const { points, world, aspect, sample } = pose ?? {}
    if (!points || sample) return
    for (const side of ['L', 'R']) {
      const [a, b] = (side === 'L') !== state.mirror ? [27, 31] : [28, 32]
      if (!points[a] || !points[b]) continue
      const flat = unit([(points[b][0] - points[a][0]) * (aspect || 2 / 3), points[a][1] - points[b][1], 0])
      const depth = world?.[a] && world[b] ? clamp(-unit(sub(world[b], world[a]))[2], -.98, .98) : 0, across = Math.sqrt(1 - depth * depth)
      const root = rot.ROOT_bind || I, way = [flat[0] * across * (state.mirror ? -1 : 1), flat[1] * across, depth]
      rot[side + '_Foot'] = blend(root, turn(align(rotate(root, toeTip(side)), way), root), state.body / 100)
    }
  }

  // pose.bones holds finished absolute rotations from a file; they replace what the solver derived from the photo points.
  // pose.offsets holds the shifts of face bones that belong to that base, in the same unmirrored frame and before
  // `face` scales them. The controls are applied on top, so saving and loading again gives the same face.
  const solverAdjust = localAdjust
  const twin = name => name.replace(/(^|_)([LR])_/, (_, a, s) => a + (s === 'L' ? 'R_' : 'L_'))
  const swapped = name => state.mirror ? twin(name) : name
  const flipX = v => [-v[0], v[1], v[2]]
  // Brows, mouth corners and the other face bones that Poseform places by shifting, not by turning.
  const shifted = /^(Jaw|LoLip|UpLip|[LR]_(Mouth|Cheek|Squint|InBrow|MidBrow|OutBrow|UpLip|LoLip))/
  // Bones of the face shape that the controls shift too. Files from other programs keep their own shape there.
  const shaped = /^CAS_(NoseTip|[LR]_Nostril|UpperMouthArea|LowerMouthArea)$/
  const shiftable = name => shifted.test(name) || shaped.test(name)
  const inverse = q => [-q[0], -q[1], -q[2], q[3]]
  const ZERO = [0, 0, 0]
  let finished = {} // the shifts of the last solve(), controls included

  /** Shifts that the controls alone give in this state. */
  function manualShifts(s) {
    const saved = { ...state }, moves = {}
    try { Object.assign(state, s); solverAdjust({}, moves) } finally { Object.assign(state, saved) }
    return moves
  }

  /** Finished shifts of a file, in the frame of the model on screen. */
  function fileShifts(bones, own) {
    const at = Object.fromEntries(bones.map(b => [b.name, b])), out = {}
    for (const b of rig) {
      const par = rig[b.parent], src = at[b.name], parentSrc = par && at[par.name]
      if (!src || !par || !(own ? shiftable(b.name) : shifted.test(b.name))) continue
      if (src.offset) { out[b.name] = src.offset; continue }
      if (!src.position || !parentSrc?.position) continue
      const local = rotate(inverse(unit(parentSrc.rotation)), sub(src.position, parentSrc.position))
      out[b.name] = sub(local, sub(b.rest, par.rest))
    }
    return out
  }

  /** The base shifts behind the finished ones of a file saved in state s. */
  function baseShifts(bones, s, { own = false, controls = true } = {}) {
    const amount = s.face / 100, manual = controls ? manualShifts(s) : {}, out = {}
    if (!amount) return out
    for (const [name, shift] of Object.entries(fileShifts(bones, own))) {
      const base = sub(shift, manual[name] ?? ZERO)
      if (Math.hypot(...base) < (own ? 1e-6 : .001)) continue
      out[s.mirror ? twin(name) : name] = mul(s.mirror ? flipX(base) : base, 1 / amount)
    }
    return out
  }

  /** Shifts as files saved before pose.offsets had them in pose.shifts. */
  function legacyShifts(nextPose, shifts) {
    const at = Object.fromEntries(shifts.map(b => [b.name, b])), out = {}
    for (const b of rig) {
      const par = rig[b.parent], src = at[b.name], parentSrc = par && at[par.name]
      if (!shifted.test(b.name) || !src?.position || !parentSrc?.position) continue
      const local = rotate(inverse(nextPose.bones[par.name] || I), sub(src.position, parentSrc.position))
      const extra = sub(local, sub(b.rest, par.rest))
      if (Math.hypot(...extra) >= .001) out[b.name] = extra
    }
    return out
  }

  localAdjust = function (rot, moves) {
    aimFeet(rot)
    if (pose?.bones) for (const b of rig) {
      const name = swapped(b.name)
      const q = pose.bones[name]
      if (!q) continue
      const finger = digits.some(d => b.name.slice(2).startsWith(d))
      rot[b.name] = blend(I, state.mirror ? [q[0], -q[1], -q[2], q[3]] : q, (finger ? state.hands : state.body) / 100)
    }
    if (pose?.bones && pose.offsets) {
      const amount = state.face / 100
      for (const b of rig) {
        if (!shiftable(b.name)) continue
        const v = pose.offsets[swapped(b.name)]
        if (v && amount) moves[b.name] = mul(state.mirror ? flipX(v) : v, amount)
        else delete moves[b.name]
      }
    }
    solverAdjust(rot, moves)
    finished = moves
  }

  /**
   * The state and the pose to show for a saved file; nothing on screen changes. sex is the model the file was saved with.
   * differs: by how many degrees the photo points alone would miss it, if the bones were taken instead. Other programs write this format with their own solver, so the bones in the file
   * can differ from what the points give here. Then the bones win: they are the pose the author saw.
   */
  function fromFile(nextState, nextPose, bones, sex) {
    const before = { state: { ...state }, pose }, known = bones.filter(b => B[b.name])
    const placed = known.filter(b => b.position), own = known.some(b => b.offset)
    const rotations = () => Object.fromEntries(known.map(b => [b.name, unit(b.rotation)]))
    // Shifts in a file without offsets are measured against the rest of the model on screen.
    const measured = job => {
      try { Object.assign(state, nextState); if (prepared !== state.sex) geometry(); return job() }
      finally { Object.assign(state, before.state); pose = before.pose }
    }
    if (known.length && !nextPose?.bones) {
      let worst = 0
      try {
        // Compare on the model the file was saved with: proportions change the solver's result.
        Object.assign(state, nextState, { sex }); pose = nextPose; solve()
        const main = /^(ROOT_bind|Pelvis|Spine\d|Neck|Head|[LR]_(UpperArm|Forearm|Hand|Thigh|Calf|Foot|(Thumb|Index|Mid|Ring|Pinky)\d))$/
        for (const b of known) if (main.test(b.name)) worst = Math.max(worst, 2 * Math.acos(Math.min(1, Math.abs(dot(unit(b.rotation), unit(B[b.name].q))))) * 180 / Math.PI)
      } finally { Object.assign(state, before.state); pose = before.pose }
      if (worst > 15) {
        // The rotations already include the corrections and mirroring, so those start from zero.
        const next = { ...nextState, ...offsetDefaults, body: 100, hands: 100, mirror: false }
        const offsets = placed.length ? measured(() => baseShifts(known, next, { own, controls: false })) : null
        return { state: next, pose: { ...nextPose, bones: rotations(), ...(offsets && { offsets }) }, differs: Math.round(worst) }
      }
    }
    if (nextPose?.bones) {
      const { shifts, offsets, ...rest } = nextPose
      let base = offsets
      if (!base && shifts?.length) base = measured(() => legacyShifts(nextPose, shifts))
      // The positions of a saved file already hold what its controls do: take that out, the controls add it again.
      else if (!base && (placed.length || own)) base = measured(() => baseShifts(known, nextState, { own }))
      return { state: nextState, pose: base ? { ...rest, offsets: base } : rest, differs: 0 }
    }
    return { state: nextState, pose: nextPose, differs: 0 }
  }

  /** Every bone of the last solve(), for a file. offset is the finished shift of a face bone; it does not depend on the proportions of the model. */
  const bones = () => rig.map(b => ({ name: b.name, parent: b.parent, position: sub(b.pos, [0, ground, 0]), rotation: b.q,
    ...(shiftable(b.name) && { offset: finished[b.name] ?? ZERO }) }))

  return { toeTip, fromFile, bones }
})()
