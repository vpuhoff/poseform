// Joints that bend or twist further than a human joint can.
// A classic script injected after bridge.js; it adds its functions to window.__poseform.
Object.assign(window.__poseform, (() => {
  const back = q => [-q[0], -q[1], -q[2], q[3]]
  const rest = (a, b) => unit(sub(B[b].rest, B[a].rest))
  /** The part of v square to the bone. */
  const square = (v, bone) => unit(sub(v, mul(bone, dot(v, bone))))
  const palmOf = side => mul(unit(cross(rest(side + '_Hand', side + '_Mid0'), rest(side + '_Pinky0', side + '_Index0'))), side === 'L' ? 1 : -1)

  // [least, most] in degrees from the rest pose. Between "limit" and "limit + SLACK" the joint is only suspicious.
  // flex: + is the natural bend (elbow and knee close, fingers curl, foot and thigh rise, spine leans forward).
  // side: out of the plane of that bend. twist: around the bone itself.
  const SLACK = 10
  // A raised shoulder is a natural gesture: up to the end of its control it is only worth a look.
  const slackOf = kind => kind === 'Clavicle' ? 25 : SLACK
  const LIMITS = {
    Spine0: { flex: [-35, 60], side: [-35, 35], twist: [-35, 35] },
    Spine1: { flex: [-35, 50], side: [-35, 35], twist: [-35, 35] },
    Spine2: { flex: [-35, 50], side: [-35, 35], twist: [-40, 40] },
    Neck: { flex: [-45, 50], side: [-40, 40], twist: [-60, 60] },
    Head: { flex: [-45, 50], side: [-40, 40], twist: [-60, 60] },
    // Neck and head together: a turn split between them can stay inside both limits and still be too far.
    // In a deep crouch the head is thrown far back to look ahead.
    Gaze: { flex: [-75, 70], side: [-50, 50], twist: [-85, 85] },
    // side: minus is up. A clavicle raised further turns the top of the shoulder into a shelf.
    Clavicle: { flex: [-30, 30], side: [-20, 20] },
    UpperArm: { twist: [-110, 110] },
    // The twist left between the clavicle and the deltoid once ShoulderTwist has taken its part back. An arm can
    // turn further, but the mesh pinches at the armpit. A clip of the game twists the arm by 77° and leaves 50° here.
    Shoulder: { twist: [-52, 52] },
    Forearm: { flex: [-10, 150], side: [-30, 30], twist: [-90, 90] },
    Hand: { flex: [-80, 85], side: [-45, 45], twist: [-65, 65] },
    Thigh: { flex: [-35, 130], side: [-60, 60], twist: [-55, 55] },
    Calf: { flex: [-8, 155], side: [-10, 10], twist: [-35, 35] },
    Foot: { flex: [-60, 40], side: [-40, 40], twist: [-35, 35] },
    // The thumb closes towards the other fingers, not towards the palm: its base turns freely, the other two joints are hinges.
    Thumb0: { flex: [-65, 65], side: [-55, 55], twist: [-50, 50] },
    Thumb1: { flex: [-45, 90], side: [-35, 35], twist: [-30, 30] },
    Thumb2: { flex: [-45, 95], side: [-35, 35], twist: [-30, 30] },
    Finger0: { flex: [-45, 100], side: [-35, 35], twist: [-35, 35] },
    Finger1: { flex: [-15, 120], side: [-20, 20], twist: [-25, 25] },
    Finger2: { flex: [-25, 95], side: [-20, 20], twist: [-25, 25] },
  }

  /**
   * How far behind the chest an arm can point: a lot when it hangs, little from the height of the shoulder up.
   * up: the height of its direction, from -1 to 1. A hand on the hip in a photo has 58 degrees with the arm at -.53.
   */
  const REACH = up => Math.round(65 - 25 * clamp(up * 2 + 1, 0, 1))

  /** Every joint that is checked: bone, the bone it turns against, its direction at rest and the way it bends. */
  function joints() {
    const list = [
      ['Spine0', 'ROOT_bind', rest('Spine0', 'Spine1'), Z], ['Spine1', 'Spine0', rest('Spine1', 'Spine2'), Z], ['Spine2', 'Spine1', rest('Spine2', 'Neck'), Z],
      ['Neck', 'Spine2', rest('Neck', 'Head'), Z], ['Head', 'Neck', Y, Z],
    ].map(([bone, parent, along, bend]) => ({ bone, parent, along, bend, kind: bone, side: '' }))
    list.push({ bone: 'Head', parent: 'Spine2', along: Y, bend: Z, kind: 'Gaze', side: '' })
    for (const side of ['L', 'R']) {
      const own = n => side + '_' + n, palm = palmOf(side)
      for (const [name, parent, end, bend] of [['Clavicle', 'Spine2', 'UpperArm', Z], ['UpperArm', own('Clavicle'), 'Forearm', Z], ['Forearm', own('UpperArm'), 'Hand', Z], ['Hand', own('Forearm'), 'Mid0', palm],
        ['Thigh', 'Pelvis', 'Calf', Z], ['Calf', own('Thigh'), 'Foot', mul(Z, -1)], ['Foot', own('Calf'), 'Toe', Y]])
        list.push({ bone: own(name), parent, along: rest(own(name), own(end)), bend, kind: name, side })
      list.push({ bone: own('ShoulderTwist'), parent: own('Clavicle'), along: rest(own('UpperArm'), own('Forearm')), bend: Z, kind: 'Shoulder', side })
      // Where the arm points against the chest: the clavicle has its own check.
      list.push({ bone: own('UpperArm'), parent: 'Spine2', along: rest(own('UpperArm'), own('Forearm')), kind: 'Reach', side })
      for (const finger of digits) for (let i = 0; i < 3; i++) {
        const bone = own(finger + i), along = i < 2 ? rest(bone, own(finger + (i + 1))) : rest(own(finger + '1'), bone)
        list.push({ bone, parent: i ? own(finger + (i - 1)) : own('Hand'), along, bend: finger === 'Thumb' ? rest(own('Hand'), own('Mid0')) : palm, kind: (finger === 'Thumb' ? finger : 'Finger') + i, side })
      }
    }
    return list.filter(j => B[j.bone] && B[j.parent])
  }

  /** Angles of a joint in degrees. The plane of the bend is fixed to the parent bone, the way a real hinge is. */
  function measure({ bone, parent, along, bend, side, kind }) {
    let q = turn(back(B[parent].q), B[bone].q)
    if (kind === 'Reach') { const [, up, front] = rotate(q, along); return { back: Math.asin(clamp(-front, -1, 1)) / RAD, most: REACH(up) } }
    if (q[3] < 0) q = mul(q, -1)
    const forward = square(bend, along), across = cross(along, forward), way = rotate(q, along)
    const sign = side === 'R' ? -1 : 1 // the same number means the same movement on both sides
    return {
      flex: Math.atan2(dot(way, forward), dot(way, along)) / RAD,
      side: sign * Math.asin(clamp(dot(way, across), -1, 1)) / RAD,
      twist: sign * 2 * Math.atan2(dot(q.slice(0, 3), along), q[3]) / RAD,
    }
  }

  const SPINE = { Spine0: 'lower_', Spine1: 'middle_', Spine2: 'chest_', Neck: 'neck_', Head: 'head_', Gaze: 'head_' }
  const LIMB = {
    Clavicle: ['collar', { flex: 'forward', side: 'lift' }], UpperArm: ['arm', { twist: 'roll' }], Reach: ['arm', { back: 'forward' }], Shoulder: ['arm', { twist: 'roll' }],
    Forearm: ['elbow', { flex: 'bend', side: 'swing', twist: 'twist' }], Hand: ['palm', { flex: 'bend', side: 'side', twist: 'twist' }],
    Thigh: ['thigh', { flex: 'lift', side: 'side', twist: 'twist' }], Calf: ['knee', { flex: 'bend', side: 'side', twist: 'twist' }], Foot: ['foot', { flex: 'flex', side: 'turn', twist: 'tilt' }],
    Thumb0: [null, { flex: 'base', side: 'spread', twist: 'twist' }], Thumb1: [null, { flex: 'middle' }], Thumb2: [null, { flex: 'tip' }],
    Finger0: [null, { flex: 'base', side: 'spread', twist: 'twist' }], Finger1: [null, { flex: 'middle' }], Finger2: [null, { flex: 'tip' }],
  }
  /** The control that turns a joint this way, if there is one, and the share of the photo in that body part. */
  function controlsOf({ bone, kind, side, axis }) {
    if (SPINE[kind]) return { id: SPINE[kind] + '_' + { flex: 'x', side: 'z', twist: 'y' }[axis], weight: SPINE[kind] + '_weight' }
    const [region, keys] = LIMB[kind], prefix = (region ?? bone.slice(2, -1)) + '_' + side + '_'
    return { id: keys[axis] && prefix + keys[axis], weight: prefix + 'weight' }
  }

  /** How far to move the control so that the angle returns to its limit; null if this control does not do it. */
  function remedy(joint, issue) {
    const { id } = controlsOf(issue)
    if (!id) return null
    const [[min, max]] = __poseform.limits([id]), start = state[id], step = start + 5 > max ? -5 : 5
    const at = value => { state[id] = value; solve(); return measure(joint)[issue.axis] }
    try {
      if (issue.kind === 'Reach') {
        // The limit depends on the height of the arm, and past the back the angle falls again: only the way forwards is right.
        for (let value = Math.ceil(start / 5) * 5 + 5; value <= max; value += 5) { state[id] = value; solve(); const now = measure(joint); if (now.back <= now.most) return { id, value } }
        return null
      }
      const slope = (at(start + step) - issue.value) / step
      if (Math.abs(slope) < .3) return null
      const goal = clamp(issue.value, issue.least, issue.most), value = clamp(Math.round(start + (goal - issue.value) / slope * 1.05), min, max)
      // The angles are not independent on large turns: promise only what a trial confirms.
      const left = at(value), over = Math.max(issue.least - left, left - issue.most, 0)
      return over < issue.over / 2 ? { id, value } : null
    } finally { state[id] = start }
  }

  /** What is wrong with the pose on screen, the worst first. all: also the angles of every joint. part: all, body or face. */
  function checkPose(all = false, part = 'all') {
    // For the face alone only the neck and the head are checked of the body.
    const wholeModel = model, list = joints().filter(j => part !== 'face' || ['Neck', 'Head', 'Gaze'].includes(j.kind)), found = [], angles = []
    let face = null
    try {
      model = [] // only the bones matter here, and without the mesh solve() is much faster
      solve()
      for (const joint of list) {
        const { bone, kind, side } = joint, now = measure(joint)
        if (kind === 'Reach') {
          const over = now.back - now.most
          if (over > 0) found.push({ joint, bone, kind, side, axis: 'back', value: now.back, least: -90, most: now.most, over, rank: over / SLACK, broken: over > SLACK })
          continue
        }
        if (all && kind !== 'Gaze') angles.push({ bone, kind, side, ...now })
        for (const [axis, [least, most]] of Object.entries(LIMITS[kind])) {
          const value = now[axis], over = Math.max(least - value, value - most)
          if (kind === 'Gaze' && found.some(f => f.axis === axis && (f.kind === 'Neck' || f.kind === 'Head'))) continue
          // An arm twisted too far is reported once, as the arm.
          if (kind === 'Shoulder' && found.some(f => f.kind === 'UpperArm' && f.side === side)) continue
          if (over > 0) found.push({ joint, bone, kind, side, axis, value, least, most, over, rank: over / slackOf(kind), broken: over > slackOf(kind) })
        }
      }
      for (const issue of found) { issue.weight = controlsOf(issue).weight; issue.fix = remedy(issue.joint, issue); delete issue.joint }
      if (part !== 'body') { face = __faceAnatomy.check(all); found.push(...face.found) }
    } finally { model = wholeModel; drawData = solve() }
    return { found: found.sort((a, b) => b.rank - a.rank), checked: list.filter(j => j.kind !== 'Gaze' && j.kind !== 'Reach').length, part,
      ...(face && { faceChecked: face.checked, view: face.view, scattered: face.scattered }), ...(all && { angles, faceAngles: face?.angles ?? [] }) }
  }

  /** A function that tells by how many degrees each angle of an arm is past its limit now; always in the same order. For searches: bones only. */
  function armStrain(side, smooth = false) {
    // The skin at the elbow crumples long before the forearm is twisted as far as it can be.
    const limits = smooth ? { ...LIMITS, Forearm: { ...LIMITS.Forearm, twist: [-60, 60] } } : LIMITS
    const list = joints().filter(j => j.side === side && ['Clavicle', 'UpperArm', 'Shoulder', 'Reach', 'Forearm', 'Hand'].includes(j.kind))
    return () => list.flatMap(joint => {
      const now = measure(joint)
      if (joint.kind === 'Reach') return [Math.max(0, now.back - now.most)]
      return Object.entries(limits[joint.kind]).map(([axis, [least, most]]) => Math.max(least - now[axis], now[axis] - most, 0))
    })
  }

  return { checkPose, armStrain }
})())
