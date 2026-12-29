// Compares the posed model with the photos of the last load_reference.
// A classic script injected after bridge.js; it adds its functions to window.__poseform.
Object.assign(window.__poseform, (() => {
  const DEGREES = 180 / Math.PI, WIDTH = 750, HEIGHT = 1000
  const SEEN = .5 // joints below this confidence are not compared
  const MAIN = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32]
  // 'hips' and 'chest' are the middles between the two hips and the two shoulders.
  const BONES = [['торс', 'hips', 'chest'], ['плечи', 12, 11], ['таз', 24, 23], ['голова', 'chest', 0],
    ['плечо', 11, 13, 'L'], ['плечо', 12, 14, 'R'], ['предплечье', 13, 15, 'L'], ['предплечье', 14, 16, 'R'],
    ['бедро', 23, 25, 'L'], ['бедро', 24, 26, 'R'], ['голень', 25, 27, 'L'], ['голень', 26, 28, 'R'], ['стопа', 27, 31, 'L'], ['стопа', 28, 32, 'R']]
  // From the middle of the hips outwards, to rebuild the figure with other proportions.
  const CHAIN = [['таз', 'hips', 23], ['таз', 'hips', 24], ['торс', 'hips', 'chest'], ['плечи', 'chest', 11], ['плечи', 'chest', 12], ...BONES.slice(3)]

  /** Joints in units of the torso, measured from the hips; y points down. */
  function figure(landmarks, visibility, [w, h]) {
    const at = Object.fromEntries(MAIN.map(i => [i, [landmarks[i][0] * w, landmarks[i][1] * h]])), seen = Object.fromEntries(MAIN.map(i => [i, (visibility?.[i] ?? 1) >= SEEN]))
    at.hips = mix(at[23], at[24], .5); at.chest = mix(at[11], at[12], .5); seen.hips = seen[23] || seen[24]; seen.chest = seen[11] || seen[12]
    const torso = Math.hypot(...sub(at.chest, at.hips)) || 1
    return { px: at, seen, at: Object.fromEntries(Object.entries(at).map(([k, p]) => [k, mul(sub(p, at.hips), 1 / torso)])) }
  }

  const releaseCanvas = canvas => { canvas.width = canvas.height = 0 }
  /** A capture decoded without an <img>: Chromium keeps those frames after the element is dropped. */
  async function bitmapOf(data, mime) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    return createImageBitmap(new Blob([bytes], { type: mime }))
  }

  /** The model from a camera angle, seen by the same detector as the photo. */
  async function lookAt(yaw, pitch, width = WIDTH, height = HEIGHT) {
    const o = { width, height, columns: 1, views: [{ yaw, pitch, label: '' }], zoom: 1, grid: false, floor: false, labels: false, skeleton: false, mime: 'image/png' }
    const picture = async background => bitmapOf(__poseform.capture({ ...o, background }).data, 'image/png')
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height
    const shown = await picture('#8a8d92')
    canvas.getContext('2d').drawImage(shown, 0, 0)
    shown.close()
    const found = (await detector('Pose')).detect(canvas).landmarks?.[0]
    const figureOf = found && figure(found.map(xyz), found.map(p => p.visibility ?? 1), [width, height])
    releaseCanvas(canvas)
    return { clear: () => picture(null), figure: figureOf }
  }

  /** The model from the camera angle of a photo, seen by the same detector as the photo. */
  async function look(photo) {
    return lookAt(photo.view?.yaw ?? 0, photo.view?.pitch ?? 0)
  }

  function known() {
    if (state.mirror) throw Error('Поза отражена (mirror): с фото её сравнить нельзя')
    const photos = __poseform.photos().filter(p => p.landmarks)
    if (!photos.length) throw Error('Нет фото для сравнения. Сначала вызовите load_reference; с transfer: false поза не изменится')
    return photos
  }

  const bend = (a, b) => Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]) * DEGREES
  const mean = list => list.length ? list.reduce((s, v) => s + v, 0) / list.length : null
  const full = ([name, , , side]) => (side ? side + ' ' : '') + name

  function measure(pairs) {
    // Lengths against the torso, over all the photos: the model is simply built differently.
    const sums = {}
    for (const { a, b } of pairs) for (const [name, from, to] of BONES) if ([a, b].every(f => f.seen[from] && f.seen[to])) {
      const s = sums[name] ??= [0, 0]
      s[0] += Math.hypot(...sub(a.at[to], a.at[from])); s[1] += Math.hypot(...sub(b.at[to], b.at[from]))
    }
    const ratio = Object.fromEntries(Object.entries(sums).map(([k, [photo, model]]) => [k, photo ? model / photo : 1]))
    const photos = pairs.map(({ photo, a, b }) => {
      const bones = {}, joints = {}, fitted = { hips: [0, 0] }
      for (const bone of BONES) {
        const [, from, to] = bone, u = sub(a.at[to], a.at[from]), v = sub(b.at[to], b.at[from])
        // A bone that points at the camera has no reliable direction in the picture.
        if ([a, b].every(f => f.seen[from] && f.seen[to]) && Math.min(Math.hypot(...u), Math.hypot(...v)) > .15) bones[full(bone)] = bend(u, v)
      }
      for (const [name, from, to] of CHAIN) fitted[to] = add(fitted[from], mul(sub(a.at[to], a.at[from]), ratio[name] ?? 1))
      for (const i of MAIN) if (a.seen[i] && b.seen[i]) joints[i] = { total: Math.hypot(...sub(b.at[i], a.at[i])) * 100, pose: Math.hypot(...sub(b.at[i], fitted[i])) * 100 }
      return { name: photo.name, yaw: photo.view?.yaw ?? 0, pitch: photo.view?.pitch ?? 0, bones, joints, angle: mean(Object.values(bones).map(Math.abs)),
        total: mean(Object.values(joints).map(j => j.total)), pose: mean(Object.values(joints).map(j => j.pose)) }
    })
    return { photos, proportions: ratio }
  }

  async function compared() {
    const pairs = [], missed = []
    for (const photo of known()) {
      const shot = await look(photo)
      if (shot.figure) pairs.push({ photo, shot, a: figure(photo.landmarks, photo.visibility, photo.size), b: shot.figure }); else missed.push(photo.name)
    }
    if (!pairs.length) throw Error('Распознавание не нашло модель ни на одном рендере')
    return { pairs, missed, result: measure(pairs) }
  }

  // ---------- Fitting a limb ----------
  const LIMBS = {
    arm: { keys: ['arm_lift', 'arm_forward', 'arm_roll', 'elbow_bend'], bones: ['плечо', 'предплечье'] }, forearm: { keys: ['arm_roll', 'elbow_bend'], bones: ['предплечье'] },
    leg: { keys: ['thigh_lift', 'thigh_side', 'thigh_twist', 'knee_bend', 'foot_flex', 'foot_turn'], bones: ['бедро', 'голень', 'стопа'] }, foot: { keys: ['foot_flex', 'foot_turn'], bones: ['стопа'] },
  }
  /** The joints the detector looks for, taken from the skeleton. */
  function skeletonJoints() {
    const at = {}
    for (const [s, k] of [['L', 0], ['R', 1]]) {
      for (const [n, i] of [['UpperArm', 11], ['Forearm', 13], ['Hand', 15], ['Thigh', 23], ['Calf', 25], ['Foot', 27]]) at[i + k] = B[s + '_' + n].pos
      at[31 + k] = add(at[27 + k], rotate(B[s + '_Foot'].q, __poseform.toeTip(s)))
    }
    return at
  }
  /** Bones of the limb in the picture of each camera, in units of the torso. */
  function project(cameras, bones) {
    const at = skeletonJoints(), hips = mix(at[23], at[24], .5), chest = mix(at[11], at[12], .5)
    return cameras.map(({ right, up }) => {
      const flat = v => [dot(v, right), -dot(v, up)], torso = Math.hypot(...flat(sub(chest, hips)))
      return bones.map(([, from, to]) => mul(flat(sub(at[to], at[from])), 1 / torso))
    })
  }

  /**
   * Changes the controls of a limb so that the detector sees the model the way it sees the photos.
   * The search works on the skeleton, corrected by how the detector's joints differ from it on the last render;
   * a new render after every search says whether the model really got closer.
   */
  async function refine(region, sides) {
    const photos = known(), limb = LIMBS[region], ids = sides.flatMap(s => limb.keys.map(k => k.replace('_', `_${s}_`)))
    const bones = BONES.filter(([name, , , s]) => limb.bones.includes(name) && sides.includes(s)), limits = __poseform.limits(ids), saved = { ...state }, start = ids.map(id => state[id]), whole = model
    const set = v => ids.forEach((id, i) => { state[id] = v[i] })
    const cameras = photos.map(p => { const a = (p.view?.yaw ?? 0) / DEGREES, b = (p.view?.pitch ?? 0) / DEGREES; return { right: [Math.cos(a), 0, -Math.sin(a)], up: [-Math.sin(a) * Math.sin(b), Math.cos(b), -Math.cos(a) * Math.sin(b)] } })
    const seenOn = photos.map(p => figure(p.landmarks, p.visibility, p.size))
    const vector = (f, [, from, to]) => sub(f.at[to], f.at[from]), both = (f, [, from, to]) => f.seen[from] && f.seen[to]
    if (!bones.some(b => seenOn.some(f => both(f, b)))) throw Error('Ни на одном фото эта часть тела не видна достаточно хорошо')
    let ratio, scale
    /**
     * Difference between a bone on the model and on the photo, about 1 per radian: across the bone and along it.
     * Length counts for less, perspective and other proportions change it. A foot seen from the front is short,
     * so its direction is compared with its length in the picture, not with the full one.
     */
    function apart(seen, wanted, j) {
      const length = Math.hypot(...wanted), way = mul(wanted, 1 / (length || 1)), d = sub(seen, wanted)
      return [(way[0] * d[1] - way[1] * d[0]) / Math.max(length, .4 / scale[j]), dot(way, d) * scale[j] * (bones[j][0] === 'стопа' ? .4 : .8)]
    }
    /** Renders the current state, and compares what is seen with the photos. */
    async function check(v) {
      set(v); render()
      const model = [], pairs = []
      for (const [i, photo] of photos.entries()) { const f = (await look(photo)).figure; model.push(f); if (f) pairs.push({ photo, a: seenOn[i], b: f }) }
      if (!pairs.length) throw Error('Распознавание не нашло модель ни на одном рендере')
      const m = measure(pairs)
      ratio ??= bones.map(([name]) => clamp(m.proportions[name] ?? 1, .8, 1.25))
      if (!scale) { const at = skeletonJoints(), torso = Math.hypot(...sub(mix(at[11], at[12], .5), mix(at[23], at[24], .5))); scale = bones.map(([, a, b]) => torso / Math.hypot(...sub(at[b], at[a]))) }
      const off = []
      photos.forEach((_, i) => bones.forEach((b, j) => { if (model[i] && both(seenOn[i], b) && both(model[i], b)) off.push(Math.min(1, Math.hypot(...apart(vector(model[i], b), mul(vector(seenOn[i], b), ratio[j]), j)))) }))
      const angles = {} // by photo: which joints are seen changes with the pose
      pairs.forEach(({ photo }, i) => { angles[photos.indexOf(photo)] = m.photos[i].bones })
      return { v, model, angles, error: off.length ? Math.sqrt(mean(off.map(x => x * x))) : Infinity }
    }
    for (const s of ['L', 'R']) __poseform.toeTip(s) // measured on the mesh, which the search takes away
    let best, first
    try {
      best = first = await check(start)
      let from = first
      for (let round = 0; round < 3; round++) {
        set(from.v); solve()
        const base = project(cameras, bones), offset = base.map((list, i) => list.map((p, j) => from.model[i] && both(from.model[i], bones[j]) ? sub(vector(from.model[i], bones[j]), p) : [0, 0]))
        let part = () => true
        const residuals = v => {
          set(v); solve()
          const now = project(cameras, bones), r = v.map((x, i) => (x - start[i]) * (ids[i].startsWith('foot') ? .004 : .008)) // chosen on known poses: less lets the limbs follow the detector's noise
          for (const [i, f] of seenOn.entries()) bones.forEach((b, j) => {
            if (!both(f, b) || !part(b[0] === 'стопа')) return
            const d = apart(add(now[i][j], offset[i][j]), mul(vector(f, b), ratio[j]), j), size = Math.hypot(...d)
            r.push(...mul(d, size > .25 ? Math.sqrt(.25 / size) : 1)) // a joint the detector misplaced must not decide
          })
          return r
        }
        let found
        try { model = []; found = from.v
          // From the hip down: fitted all at once, the leg moves to please the foot, which the detector sees worst.
          if (region === 'leg') for (const foot of [false, true]) {
            const own = ids.flatMap((id, i) => id.startsWith('foot') === foot ? [i] : []), fill = w => { const v = [...found]; own.forEach((i, k) => { v[i] = w[k] }); return v }
            part = isFoot => isFoot === foot
            found = fill(__views.descend(own.map(i => found[i]), own.map(i => limits[i]), w => residuals(fill(w))).v)
          }
          else found = __views.descend(found, limits, residuals).v
        } finally { model = whole }
        if (found.every((x, i) => x === from.v[i])) break
        const next = await check(found)
        if (next.error < best.error) best = next
        else if (next.error > from.error * 1.1) break
        from = next
      }
    } finally { model = whole; Object.assign(state, saved); render() }
    // The detector itself wavers: a smaller gain is not a gain.
    const better = best.error < first.error * .92
    if (better) __poseform.apply(Object.fromEntries(ids.map((id, i) => [id, best.v[i]])))
    const over = (one, other) => Object.fromEntries(bones.map(b => [full(b), mean(Object.keys(one).flatMap(i => full(b) in one[i] && full(b) in (other[i] ?? {}) ? [Math.abs(one[i][full(b)])] : []))]))
    return { better, before: over(first.angles, best.angles), after: over(best.angles, first.angles), error: [first.error, best.error], changed: better ? Object.fromEntries(ids.map((id, i) => [id, best.v[i]]).filter(([, v], i) => v !== start[i])) : {}, clash: __poseform.intersections() }
  }

  async function evaluate() { const { result, missed } = await compared(); return { ...result, missed } }

  // ---------- Camera of the current pose, as on the photo ----------
  const wrap = d => ((d + 180) % 360 + 360) % 360 - 180
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
  const span = v => Math.hypot(v[0], v[1])
  const heading = v => Math.atan2(v[1], v[0]) * DEGREES
  const turn = (a, b) => Math.abs(wrap(a - b))
  const SEARCH = { width: 360, height: 480 }

  /** Torso cues that stay useful when the arms and legs differ from the photo. */
  function torsoView(fig) {
    if (!fig?.seen[11] || !fig.seen[12] || !fig.seen[23] || !fig.seen[24]) return null
    const shoulders = sub(fig.at[11], fig.at[12]), hips = sub(fig.at[23], fig.at[24])
    const vis = i => fig.seen[i] ? 1 : 0
    return {
      shoulderSpan: span(shoulders), hipSpan: span(hips),
      shoulderAng: heading(shoulders), hipAng: heading(hips),
      facing: Math.sign(fig.at[11][0] - fig.at[12][0]),
      hipFacing: Math.sign(fig.at[23][0] - fig.at[24][0]),
      nose: fig.seen[0] ? 1 : 0,
      noseX: fig.seen[0] ? fig.at[0][0] - fig.at.chest[0] : 0,
      headY: fig.seen[0] ? fig.at[0][1] : fig.at.chest[1] - .45,
      leftShoulder: vis(11), rightShoulder: vis(12),
    }
  }

  function torsoError(seen, wanted, pitch, photoPitch) {
    const side = (a, b) => a && b && a !== b ? 1 : 0
    // Span and head height also follow body proportions, so they stay weaker than facing and the nose.
    const tilt = photoPitch == null ? pitch : pitch - photoPitch
    return Math.hypot(
      (seen.shoulderSpan - wanted.shoulderSpan) * 1.1,
      (seen.hipSpan - wanted.hipSpan) * .8,
      turn(seen.shoulderAng, wanted.shoulderAng) / 40,
      turn(seen.hipAng, wanted.hipAng) / 50,
      side(seen.facing, wanted.facing) * 1.6,
      side(seen.hipFacing, wanted.hipFacing) * .8,
      (seen.nose - wanted.nose) * .8,
      (seen.noseX - wanted.noseX) * 1.6,
      (seen.headY - wanted.headY) * .45,
      (seen.leftShoulder - wanted.leftShoulder) * .4,
      (seen.rightShoulder - wanted.rightShoulder) * .4,
      tilt * .012,
    )
  }

  async function consider(yaw, pitch, wanted, photoPitch) {
    const shot = await lookAt(wrap(yaw), clamp(pitch, -85, 85), SEARCH.width, SEARCH.height)
    const view = shot.figure && torsoView(shot.figure)
    const at = { yaw: wrap(yaw), pitch: clamp(pitch, -85, 85) }
    return view ? { ...at, error: torsoError(view, wanted, at.pitch, photoPitch) } : null
  }

  function keepBest(best, next) {
    return next && (!best || next.error < best.error - 1e-6) ? next : best
  }

  function apartViews(list, gap = 25) {
    const out = []
    for (const item of list) if (out.every(other => turn(item.yaw, other.yaw) >= gap || Math.abs(item.pitch - other.pitch) >= 8)) out.push(item)
    return out
  }

  async function matchPhoto(photo) {
    const wanted = torsoView(figure(photo.landmarks, photo.visibility, photo.size))
    if (!wanted) throw Error(`${photo.name}: на фото не видно плеч и таза, ракурс по корпусу не найти`)
    const photoPitch = photo.view?.pitch
    const pitches = [...new Set([photoPitch ?? 0, -10, 0, 8, 14].map(v => Math.round(v)))]
    const ranked = []
    let best = null
    for (let yaw = -180; yaw < 180; yaw += 30) for (const pitch of pitches) {
      const hit = await consider(yaw, pitch, wanted, photoPitch)
      if (hit) { ranked.push(hit); best = keepBest(best, hit) }
    }
    if (!best) throw Error(`${photo.name}: модель не распозналась ни с одного ракурса`)
    for (const yaw of [-20, -15, -10, -5, 5, 10, 15, 20]) best = keepBest(best, await consider(best.yaw + yaw, best.pitch, wanted, photoPitch))
    for (const pitch of [-8, -4, 4, 8]) best = keepBest(best, await consider(best.yaw, best.pitch + pitch, wanted, photoPitch))
    ranked.push(best)
    ranked.sort((a, b) => a.error - b.error)
    return { name: photo.name, yaw: Math.round(best.yaw), pitch: Math.round(best.pitch), error: best.error, alternates: apartViews(ranked).slice(1, 3).map(({ yaw, pitch, error }) => ({ yaw: Math.round(yaw), pitch: Math.round(pitch), error })) }
  }

  async function matchView() {
    const photos = known(), found = []
    for (const photo of photos) found.push(await matchPhoto(photo))
    return { photos: found }
  }

  async function matchPicture({ width = 280, height = 400 } = {}) {
    const result = await matchView(), photos = known()
    const columns = Math.min(photos.length, 4), rows = Math.ceil(photos.length / columns)
    const out = document.createElement('canvas'), g = out.getContext('2d')
    out.width = columns * width * 2; out.height = rows * height
    g.fillStyle = '#5b5d62'; g.fillRect(0, 0, out.width, out.height)
    for (const [i, photo] of photos.entries()) {
      const view = result.photos[i], image = await bitmapOf(photo.data, photo.mime)
      const shot = await lookAt(view.yaw, view.pitch, width, height), clear = await shot.clear()
      const x = i % columns * width * 2, y = Math.floor(i / columns) * height
      const fit = (src, sx, sw, sh) => {
        const k = Math.min(width / sw, height / sh), dw = sw * k, dh = sh * k
        g.drawImage(src, sx + (width - dw) / 2, y + (height - dh) / 2, dw, dh)
      }
      fit(image, x, photo.size[0], photo.size[1])
      fit(clear, x + width, width, height)
      const label = `${photo.name}  yaw ${view.yaw}  pitch ${view.pitch}`
      g.font = '600 14px sans-serif'; g.fillStyle = '#000b'; g.fillRect(x + 6, y + 6, g.measureText(label).width + 14, 24)
      g.fillStyle = '#fff'; g.fillText(label, x + 13, y + 23)
      image.close(); clear.close()
    }
    const shot = { data: out.toDataURL('image/jpeg', .9).split(',')[1], width: out.width, height: out.height, result }
    releaseCanvas(out)
    return shot
  }

  const LINES = [[11, 12, 24, 23, 11], [11, 13, 15], [12, 14, 16], [23, 25, 27, 31], [24, 26, 28, 32]]
  function lines(g, f, place, colour) {
    g.save(); g.strokeStyle = colour; g.fillStyle = colour; g.lineWidth = 2.5; g.lineJoin = 'round'
    for (const path of LINES) for (let i = 1; i < path.length; i++) if (f.seen[path[i - 1]] && f.seen[path[i]]) { g.beginPath(); g.moveTo(...place(f.px[path[i - 1]])); g.lineTo(...place(f.px[path[i]])); g.stroke() }
    for (const i of MAIN) if (f.seen[i]) { g.beginPath(); g.arc(...place(f.px[i]), 3.5, 0, 7); g.fill() }
    g.restore()
  }

  /** Photo above, model below in the same place and size; or the model over the photo. */
  async function picture({ mode, lines: marked, width, height }) {
    const { pairs, missed, result } = await compared(), rows = mode === 'side' ? 2 : 1, columns = Math.min(pairs.length, mode === 'side' ? 8 : 4)
    const out = document.createElement('canvas'), g = out.getContext('2d')
    out.width = columns * width; out.height = Math.ceil(pairs.length / columns) * rows * height
    g.fillStyle = '#5b5d62'; g.fillRect(0, 0, out.width, out.height)
    for (const [i, { photo, shot, a, b }] of pairs.entries()) {
      const image = await bitmapOf(photo.data, photo.mime)
      // The model on the photo: the same size and place on average over the joints both show.
      const both = MAIN.filter(k => a.seen[k] && b.seen[k]), middle = f => mul(both.map(k => f.px[k]).reduce(add), 1 / both.length), ma = middle(a), mb = middle(b)
      let top = 0, bottom = 0
      for (const k of both) { const u = sub(a.px[k], ma), v = sub(b.px[k], mb); top += dot(u, v); bottom += dot(v, v) }
      const size = top / bottom, points = MAIN.filter(k => a.seen[k]).map(k => a.px[k]).concat(both.map(k => add(ma, mul(sub(b.px[k], mb), size))))
      const xs = points.map(p => p[0]), ys = points.map(p => p[1]), tall = Math.max(...ys) - Math.min(...ys), pad = tall * .12
      const box = [Math.min(...xs) - pad, Math.min(...ys) - pad * 1.5, Math.max(...xs) + pad, Math.max(...ys) + pad], k = Math.min(width / (box[2] - box[0]), height / (box[3] - box[1]))
      for (let row = 0; row < rows; row++) {
        const x = i % columns * width, y = (Math.floor(i / columns) * rows + row) * height
        const onPhoto = ([px, py]) => [x + width / 2 + (px - (box[0] + box[2]) / 2) * k, y + height / 2 + (py - (box[1] + box[3]) / 2) * k], onModel = p => onPhoto(add(ma, mul(sub(p, mb), size)))
        g.save(); g.beginPath(); g.rect(x, y, width, height); g.clip()
        if (!row) g.drawImage(image, ...onPhoto([0, 0]), photo.size[0] * k, photo.size[1] * k)
        if (row || mode === 'overlay') {
          g.globalAlpha = mode === 'overlay' ? .55 : 1
          const clear = await shot.clear()
          g.drawImage(clear, ...onModel([0, 0]), WIDTH * size * k, HEIGHT * size * k)
          clear.close()
          g.globalAlpha = 1
        }
        if (marked) { lines(g, a, onPhoto, '#35e07f'); if (row || mode === 'overlay') lines(g, b, onModel, '#ff8a3d') }
        if (!row) {
          const r = result.photos[i], label = `${photo.name}  yaw ${r.yaw}  ${r.angle?.toFixed(1)}°`
          g.font = '600 14px sans-serif'; g.fillStyle = '#000b'; g.fillRect(x + 6, y + 6, g.measureText(label).width + 14, 24); g.fillStyle = '#fff'; g.fillText(label, x + 13, y + 23)
        }
        g.restore()
      }
      image.close()
    }
    const shot = { data: out.toDataURL('image/jpeg', .9).split(',')[1], width: out.width, height: out.height, result: { ...result, missed } }
    releaseCanvas(out)
    return shot
  }

  return { evaluate, picture, refine, matchView, matchPicture }
})())
