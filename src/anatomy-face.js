// Face bones that turn or shift further than a face can. Used by checkPose in anatomy.js.
// A classic script injected after bridge.js; it measures the finished bones, whatever moved them: photo, controls or a file.
window.__faceAnatomy = (() => {
  const back = q => [-q[0], -q[1], -q[2], q[3]]
  // Between "limit" and "limit + slack" the movement is only suspicious.
  const SLACK = { '°': 8, 'мм': 5 }
  const range = Object.fromEntries(regions.flatMap(r => Object.values(r.configs).flat()).map(f => [f.id, [f.min, f.max]]))
  range.face = [0, 100]

  /** Rotation of a bone against another one, in the rest axes. */
  const short = q => q[3] < 0 ? mul(q, -1) : q
  const local = (bone, parent = rig[B[bone].parent].name) => short(turn(back(B[parent].q), B[bone].q))
  /** How far a bone is shifted from the place its parent would put it, in millimetres. */
  const moved = bone => { const b = B[bone], p = rig[b.parent]; return mul(sub(rotate(back(p.q), sub(b.pos, p.pos)), sub(b.rest, p.rest)), 1000) }
  /** Where the bone looks: yaw to the model's left, pitch up, both in degrees. */
  const gaze = q => { const [x, y, z] = rotate(q, Z); return { yaw: Math.atan2(x, z) / RAD, pitch: Math.asin(clamp(y, -1, 1)) / RAD } }
  const twist = (q, a) => 2 * Math.atan2(dot(q.slice(0, 3), a), q[3]) / RAD
  const whole = q => 2 * Math.acos(Math.min(1, q[3])) / RAD
  /** What is left of a rotation once the turn around the hinge is taken away. */
  const offHinge = q => whole(short(turn(back(axis(X, twist(q, X) * RAD)), q)))

  // Shifts in millimetres: x outwards (to the model's left for bones in the middle), y up, z forward.
  // One control at its end and a full expression from a photo mostly stay inside; stacked extremes and foreign rigs do not.
  // Cheeks and mouth corners have room to spare: a file saved on another model shifts them by several millimetres.
  const SHIFTS = {
    Jaw: { x: [-13, 13], y: [-8, 8], z: [-13, 13], ids: { x: ['jaw__side'], z: ['jaw__forward'] } },
    InBrow: { x: [-8, 8], y: [-13, 17], z: [-6, 6], ids: { x: ['brow_#_knit'], y: ['brow_#_inner', 'brow_#_lift'] }, weight: 'brow_#_weight' },
    MidBrow: { x: [-6, 6], y: [-13, 17], z: [-6, 6], ids: { x: ['brow_#_knit'], y: ['brow_#_middle', 'brow_#_lift'] }, weight: 'brow_#_weight' },
    OutBrow: { x: [-6, 6], y: [-13, 17], z: [-6, 6], ids: { x: ['brow_#_knit'], y: ['brow_#_outer', 'brow_#_lift'] }, weight: 'brow_#_weight' },
    Cheek: { x: [-8, 8], y: [-14, 15], z: [-10, 12], ids: { y: ['cheek_#_height', 'mouth__smile'], z: ['cheek_#_puff'] } },
    Squint: { x: [-6, 6], y: [-6, 8], z: [-6, 6], ids: { y: ['eye_#_squint'] }, weight: 'eye_#_weight' },
    NoseTip: { x: [-6, 6], y: [-7, 7], z: [-6, 6], ids: { x: ['nose__side'], y: ['nose__tip'] } },
    Nostril: { x: [-6, 6], y: [-5, 5], z: [-5, 5], ids: { x: ['cheek_#_nostril'], y: ['cheek_#_flare'] } },
    Mouth: { x: [-12, 14], y: [-14, 19], z: [-8, 8], ids: { x: ['corner_#_width', 'mouth__width', 'mouth__purse', 'mouth__smile'], y: ['corner_#_height', 'mouth__smile'] }, weight: 'mouth__weight' },
    UpLip: { x: [-6, 6], y: [-8, 9], z: [-8, 10], ids: { y: ['mouth__upper'], z: ['mouth__purse'] }, weight: 'mouth__weight' },
    LoLip: { x: [-6, 6], y: [-10, 9], z: [-8, 10], ids: { y: ['mouth__lower'], z: ['mouth__purse'] }, weight: 'mouth__weight' },
    SideUpLip: { x: [-6, 6], y: [-8, 10], z: [-8, 10], ids: { y: ['corner_#_upper', 'mouth__upper'] } },
    SideLoLip: { x: [-6, 6], y: [-10, 9], z: [-8, 10], ids: { y: ['corner_#_lower', 'mouth__lower'] } },
    UpperMouthArea: { x: [-10, 10], y: [-6, 6], z: [-8, 8], ids: { x: ['mouth__side'], z: ['mouth__purse'] } },
    LowerMouthArea: { x: [-10, 10], y: [-6, 6], z: [-8, 8], ids: { x: ['mouth__side'], z: ['mouth__purse'] } },
  }
  const OTHER = { x: [-8, 8], y: [-8, 8], z: [-8, 8], ids: {} } // bones that only shape the face in CAS
  const HINGED = ['Jaw', 'Eye', 'UpLid', 'LoLid']

  function faceBones() {
    const inside = new Set(['Head']), list = []
    for (const b of rig) if (inside.has(rig[b.parent]?.name)) { inside.add(b.name); if (!/slot|Glasses/.test(b.name)) list.push(b.name) }
    return list
  }

  /** Every measurement of the face: { bone, kind, side, axis, unit, least, most, slack, read, ids, weight }. */
  function probes() {
    const list = [], bones = faceBones()
    const probe = (bone, kind, axis, unit, [least, most], read, ids = [], extra = {}) => {
      const side = bone.match(/(?:^|_)([LR])_/)?.[1] ?? '', own = id => id.replace('#', side)
      list.push({ bone, kind, side, axis, unit, least, most, slack: SLACK[unit], read, ids: ids.map(own), ...extra, weight: extra.weight && own(extra.weight) })
    }

    if (B.Jaw) {
      probe('Jaw', 'Jaw', 'open', '°', [-3, 27], () => twist(local('Jaw'), X), ['jaw__open'], { slack: 4, weight: 'jaw__weight' })
      probe('Jaw', 'Jaw', 'yaw', '°', [-8, 8], () => gaze(local('Jaw')).yaw)
      probe('Jaw', 'Jaw', 'roll', '°', [-8, 8], () => twist(local('Jaw'), Z))
    }
    for (const side of ['L', 'R']) {
      const eye = side + '_Eye', up = side + '_UpLid', low = side + '_LoLid', weight = 'eye_#_weight'
      if (B[eye]) {
        probe(eye, 'Eye', 'yaw', '°', [-45, 45], () => gaze(local(eye)).yaw, ['eye_#_horizontal', 'look__horizontal'], { weight })
        probe(eye, 'Eye', 'pitch', '°', [-35, 35], () => gaze(local(eye)).pitch, ['eye_#_vertical', 'look__vertical'], { weight })
        probe(eye, 'Eye', 'roll', '°', [-20, 20], () => twist(local(eye), Z))
      }
      if (B[up]) probe(up, 'UpLid', 'close', '°', [-24, 30], () => twist(local(up), X), ['eye_#_upper', 'eye_#_close', 'eye_#_squint'], { weight })
      if (B[low]) probe(low, 'LoLid', 'close', '°', [-15, 18], () => -twist(local(low), X), ['eye_#_lower', 'eye_#_close', 'eye_#_squint'], { weight })
      for (const [lid, kind] of [[up, 'UpLid'], [low, 'LoLid']]) if (B[lid]) probe(lid, kind, 'turn', '°', [0, 12], () => offHinge(local(lid)))
      if (B[up] && B[low]) probe(up, 'Lids', 'close', '°', [-32, 42], () => twist(local(up), X) - twist(local(low), X),
        ['eye_#_close', 'eye_#_upper', 'eye_#_lower', 'eye_#_squint'], { weight, unless: [[up, 'close'], [low, 'close']] })
      const [a, m, c] = ['InBrow', 'MidBrow', 'OutBrow'].map(n => `${side}_${n}`)
      if (B[a] && B[m] && B[c]) probe(m, 'Brow', 'kink', 'мм', [-10, 10], () => moved(m)[1] - (moved(a)[1] + moved(c)[1]) / 2,
        ['brow_#_middle', 'brow_#_inner', 'brow_#_outer'], { weight: 'brow_#_weight' })
    }
    if (B.L_Eye && B.R_Eye) {
      const both = k => [gaze(local('L_Eye', 'Head'))[k], gaze(local('R_Eye', 'Head'))[k]]
      // Eyes come together to look at something near; they hardly ever part or look at different heights.
      // On small faces the detector often misreads one eye, so the margin is wide.
      probe('L_Eye', 'Eyes', 'apart', '°', [-30, 15], () => { const [l, r] = both('yaw'); return l - r }, ['eye_L_horizontal', 'eye_R_horizontal'], { side: '', slack: 12 })
      probe('L_Eye', 'Eyes', 'split', '°', [-12, 12], () => { const [l, r] = both('pitch'); return l - r }, ['eye_L_vertical', 'eye_R_vertical'], { side: '' })
    }
    // The gap the lips make by themselves, without the jaw.
    if (B.UpLip && B.LoLip) probe('UpLip', 'Lips', 'gap', 'мм', [-8, 12], () => moved('UpLip')[1] - moved('LoLip')[1], ['mouth__upper', 'mouth__lower'],
      { weight: 'mouth__weight', unless: [['UpLip', 'y'], ['LoLip', 'y']] })
    if (B.Jaw && B.CAS_UpperMouthArea && B.CAS_LowerMouthArea) probe('Jaw', 'Lips', 'skew', 'мм', [-13, 13],
      () => moved('Jaw')[0] + moved('CAS_LowerMouthArea')[0] - moved('CAS_UpperMouthArea')[0], ['jaw__side'], { unless: [['Jaw', 'x'], ['CAS_UpperMouthArea', 'x'], ['CAS_LowerMouthArea', 'x']] })

    for (const bone of bones) {
      const side = bone.match(/(?:^|_)([LR])_/)?.[1], name = bone.replace(/^CAS_/, '').replace(/^[LR]_/, '')
      const kind = side && /^(Up|Lo)Lip$/.test(name) ? 'Side' + name : name, known = SHIFTS[kind], spec = known ?? OTHER, label = known ? kind : 'Other'
      const extra = { weight: spec.weight }
      if (kind !== 'Eye' && kind !== 'UpLid' && kind !== 'LoLid') {
        ;['x', 'y', 'z'].forEach((a, i) => probe(bone, label, a, 'мм', spec[a], () => moved(bone)[i] * (i === 0 && side === 'R' ? -1 : 1), spec.ids[a], extra))
      } else probe(bone, kind, 'shift', 'мм', [0, 5], () => Math.hypot(...moved(bone)))
      if (!HINGED.includes(kind)) probe(bone, label, 'turn', '°', [0, 20], () => whole(local(bone)))
    }
    return list
  }

  const excess = (p, v) => Math.max(p.least - v, v - p.most, 0)
  const at = (id, value, read) => { const was = state[id]; state[id] = value; solve(); try { return read() } finally { state[id] = was } }

  /** The control that brings the value back with the least effort. A control already moved by hand goes first. */
  function remedy(p, value) {
    const over = excess(p, value), goal = clamp(value, p.least, p.most)
    let best = null
    for (const [order, id] of p.ids.entries()) {
      const [min, max] = range[id], start = state[id], span = max - min, step = (start + span / 20 > max ? -1 : 1) * span / 20
      const slope = (at(id, start + step, p.read) - value) / step
      if (Math.abs(slope) * span < over) continue
      const change = (goal - value) / slope * 1.05, next = clamp(start + Math.sign(change) * Math.ceil(Math.abs(change)), min, max)
      if (excess(p, at(id, next, p.read)) > .05) continue
      const effort = Math.abs(next - start) / span + (Math.abs(next) < Math.abs(start) ? 0 : 1) + order * .01
      if (!best || effort < best.effort) best = { id, value: next, effort }
    }
    return best && { id: best.id, value: best.value }
  }
  /** Which share of the base pose would help if lowered. */
  const weaker = (p, value) => [p.weight, 'face'].find(id => id && state[id] > 0 && excess(p, at(id, 0, p.read)) < excess(p, value) / 2) ?? ''

  function check(all = false) {
    const list = probes(), values = list.map(p => p.read()), found = [], worst = {}
    const hit = new Set(list.filter((p, i) => !p.unless && excess(p, values[i]) > .05).map(p => p.bone + p.axis))
    // Many bones far out of place at once: the face in the file does not fit, and fixing them one by one is pointless.
    const scattered = new Set(list.filter((p, i) => p.unit === 'мм' && excess(p, values[i]) > p.slack).map(p => p.bone)).size >= 6
    list.forEach((p, i) => {
      const value = values[i], over = excess(p, value)
      if (over <= .05 || p.unless?.some(([b, a]) => hit.has(b + a))) return
      const { bone, kind, side, axis, unit, least, most, slack } = p
      // Of the three directions of one shift only the worst is told.
      const key = ['x', 'y', 'z'].includes(axis) ? bone : bone + kind + axis
      if (!worst[key] || over / slack > worst[key].rank) worst[key] = { p, bone, kind, side, axis, unit, value, least, most, over, rank: over / slack, broken: over > slack, face: true }
    })
    for (const { p, ...issue } of Object.values(worst)) {
      const fix = scattered ? null : remedy(p, issue.value)
      found.push({ ...issue, fix, weight: fix ? '' : weaker(p, issue.value) })
    }
    const { yaw, pitch } = gaze(B.Head.q) // the camera that looks straight into the face
    return { found, scattered, checked: faceBones().length, view: { yaw: Math.round(yaw) || 0, pitch: Math.round(clamp(pitch, -85, 85)) || 0 },
      ...(all && { angles: list.map(({ bone, kind, side, axis, unit }, i) => ({ bone, kind, side, axis, unit, value: values[i] })) }) }
  }

  return { check }
})()
