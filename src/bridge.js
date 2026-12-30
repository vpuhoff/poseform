// Runs inside the Poseform page as a classic script, so it sees the app's own
// top-level bindings (state, camera, regions, edit, paint, ...).
// Every function that touches the camera is synchronous: the user never sees an intermediate frame.
window.__poseform = (() => {
  const GENERAL = {
    body: ['Тело', 0, 100, '%'], hands: ['Кисти и пальцы', 0, 100, '%'], face: ['Мимика', 0, 100, '%'],
  }
  const FLAGS = { mirror: 'Отразить позу', texture: 'Текстуры', bones: 'Скелет' }
  const clone = v => structuredClone(v)
  const releaseCanvas = canvas => { canvas.width = canvas.height = 0 }

  // Chromium keeps the previous decoded frame of <img> when src changes, even after the blob URL is revoked.
  // The photo is shown on a canvas instead: each frame is drawn from an ImageBitmap, and the bitmap is closed.
  function photoSurface() {
    const current = document.getElementById('ref')
    if (current instanceof HTMLCanvasElement) return current
    const canvas = document.createElement('canvas')
    canvas.id = 'ref'
    canvas.onload = current.onload
    let shown = current.getAttribute('src') || '', ready = Promise.resolve()
    if (current.naturalWidth) {
      canvas.width = current.naturalWidth; canvas.height = current.naturalHeight
      canvas.getContext('2d').drawImage(current, 0, 0)
    }
    const draw = async src => {
      if (!src) { releaseCanvas(canvas); return }
      const bitmap = await createImageBitmap(await (await fetch(src)).blob())
      canvas.width = bitmap.width; canvas.height = bitmap.height
      canvas.getContext('2d').drawImage(bitmap, 0, 0)
      bitmap.close()
      canvas.onload?.(new Event('load'))
    }
    Object.defineProperties(canvas, {
      naturalWidth: { get: () => canvas.width },
      naturalHeight: { get: () => canvas.height },
      src: {
        get: () => shown,
        set: value => {
          shown = String(value)
          // pick() draws the bitmap itself and only marks src so a failed open can be noticed.
          ready = shown.startsWith('bitmap:') ? Promise.resolve() : draw(shown).catch(() => {})
        },
      },
      decode: { value: () => ready },
    })
    current.replaceWith(canvas)
    return canvas
  }
  photoSurface()

  const openDetector = detector
  detector = async which => {
    const engine = await openDetector(which)
    return { detect(image) {
      const result = engine.detect(image)
      // PoseLandmarkerResult holds native buffers until close(). Face and hand results have no close.
      if (typeof result?.close === 'function') queueMicrotask(() => result.close())
      return result
    } }
  }

  const nativeAnalyze = analyze
  analyze = async function () {
    const made = [], create = document.createElement
    document.createElement = function (tag, options) {
      const el = create.call(document, tag, options)
      if (String(tag).toLowerCase() === 'canvas') made.push(el)
      return el
    }
    try { return await nativeAnalyze() }
    finally {
      document.createElement = create
      for (const canvas of made) if (!canvas.isConnected) releaseCanvas(canvas)
    }
  }

  pick = async function (file) {
    if (!file) return
    if (!/^image\/(jpeg|png|webp|avif)$/.test(file.type)) return toast('Выберите JPG, PNG, WebP или AVIF')
    let bitmap
    try { bitmap = await createImageBitmap(file) }
    catch { return toast('Не удалось открыть фото') }
    const surface = photoSurface()
    surface.width = bitmap.width; surface.height = bitmap.height
    surface.getContext('2d').drawImage(bitmap, 0, 0)
    // recognise() treats an unchanged src as a failed open.
    surface.src = `bitmap:${file.name}:${bitmap.width}x${bitmap.height}:${performance.now()}`
    bitmap.close()
    $('badge').hidden = false; $('badge').textContent = surface.width + ' × ' + surface.height; $('demo').hidden = false
    await analyze()
  }

  function controls() {
    const list = Object.entries(GENERAL).map(([id, [label, min, max, unit]]) =>
      ({ id, label, min, max, unit, type: 'number', group: 'general', region: 'general', side: '' }))
    for (const [id, label] of Object.entries(FLAGS)) list.push({ id, label, type: 'boolean', group: 'general', region: 'general', side: '' })
    list.push({ id: 'sex', label: 'Модель', type: 'sex', options: ['female', 'male', ...(__models.available() ? ['custom'] : [])], group: 'general', region: 'general', side: '' })
    for (const r of regions) for (const [side, fields] of Object.entries(r.configs)) for (const f of fields)
      list.push({ id: f.id, key: f.key, label: f.label, min: f.min, max: f.max, unit: f.unit, type: 'number', group: r.group, region: r.id, regionTitle: r.title, side })
    return list.map(c => ({ ...c, value: state[c.id], default: defaults[c.id] }))
  }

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
   * Loads a saved pose. Other programs write this format with their own solver, so the bones in the file
   * can differ from what the points give here. Then the bones win: they are the pose the author saw.
   */
  function load(nextState, nextPose, bones, sex) {
    const before = snapshot(), known = bones.filter(b => B[b.name])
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
        apply(next, offsets ? { ...nextPose, bones: rotations(), offsets } : nextPose)
        return Math.round(worst)
      }
    }
    if (nextPose?.bones) {
      const { shifts, offsets, ...rest } = nextPose
      let base = offsets
      if (!base && shifts?.length) base = measured(() => legacyShifts(nextPose, shifts))
      // The positions of a saved file already hold what its controls do: take that out, the controls add it again.
      else if (!base && (placed.length || own)) base = measured(() => baseShifts(known, nextState, { own }))
      apply(nextState, base ? { ...rest, offsets: base } : rest)
      return 0
    }
    apply(nextState, nextPose)
    return 0
  }

  const snapshot = () => clone({ state, pose })

  // Apply atomically: a pose the solver cannot digest must not leave the app broken.
  function apply(nextState, nextPose) {
    const before = snapshot()
    try {
      Object.assign(state, nextState)
      if (nextPose !== undefined) pose = nextPose
      render()
      if (!drawData.every(Number.isFinite)) throw Error('поза даёт некорректную геометрию')
      record()
    } catch (e) {
      Object.assign(state, before.state); pose = before.pose; render()
      throw e
    }
  }

  function history(direction, steps) {
    let moved = 0
    while (moved < steps && stack[cursor + direction]) { restore(direction); moved++ }
    return { moved, canUndo: cursor > 0, canRedo: cursor < stack.length - 1 }
  }

  function capture(o) {
    const RADIANS = Math.PI / 180
    const el = $('scene'), saved = { camera: { ...camera }, bones: state.bones, texture: state.texture, tracked, mirror: state.mirror }
    const dpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    // Lay out at a fixed logical height so framing does not depend on the output size or the window.
    const logicalH = 900, logicalW = logicalH * o.width / o.height
    const columns = Math.min(o.columns, o.views.length), rows = Math.ceil(o.views.length / columns)
    const out = document.createElement('canvas')
    out.width = o.width * columns; out.height = o.height * rows
    const g = out.getContext('2d')
    try {
      Object.defineProperty(el, 'clientWidth', { value: logicalW, configurable: true })
      Object.defineProperty(el, 'clientHeight', { value: logicalH, configurable: true })
      Object.defineProperty(window, 'devicePixelRatio', { value: o.height / logicalH, configurable: true })
      if (o.skeleton !== undefined) state.bones = o.skeleton
      if (o.textures !== undefined) state.texture = o.textures
      if (o.cas) { state.mirror = !state.mirror; render() }
      let zoomBase = 1
      tracked = null
      if (o.focus) {
        const r = regions.find(r => r.id === o.focus.region)
        const sides = r.paired ? (o.focus.side === 'both' ? ['L', 'R'] : [o.focus.side]) : ['']
        const close = r.group === 'Пальцы' || r.group === faceGroup
        zoomBase = close ? 6 : r.id === 'root' ? 1 : ['head', 'neck', 'palm', 'foot', 'toes'].includes(r.id) ? 4 : 2
        if (sides.length > 1 && r.group !== faceGroup) zoomBase = 1.32
        tracked = { anchors: sides.map(s => (s ? s + '_' : '') + r.anchor), close }
      }
      o.views.forEach((v, i) => {
        Object.assign(camera, { yaw: v.yaw * RADIANS, pitch: v.pitch * RADIANS, zoom: zoomBase * o.zoom, dx: 0, dy: 0, grid: o.grid })
        paint()
        const x = i % columns * o.width, y = Math.floor(i / columns) * o.height
        g.save(); g.beginPath(); g.rect(x, y, o.width, o.height); g.clip()
        if (o.background) { g.fillStyle = o.background; g.fillRect(x, y, o.width, o.height) }
        for (const id of o.floor ?? o.background ? ['floor', 'scene', 'overlay'] : ['scene', 'overlay']) g.drawImage($(id), x, y, o.width, o.height)
        if (o.labels) {
          const caption = o.cas ? `${v.label} CAS` : v.label
          g.font = '600 15px sans-serif'; g.fillStyle = '#000a'
          g.fillRect(x + 8, y + 8, g.measureText(caption).width + 16, 26)
          g.fillStyle = '#fff'; g.fillText(caption, x + 16, y + 26)
        }
        g.restore()
      })
    } finally {
      delete el.clientWidth; delete el.clientHeight
      if (dpr) Object.defineProperty(window, 'devicePixelRatio', dpr); else delete window.devicePixelRatio
      Object.assign(camera, saved.camera); state.bones = saved.bones; state.texture = saved.texture; tracked = saved.tracked
      if (state.mirror !== saved.mirror) { state.mirror = saved.mirror; render() } else paint()
    }
    const shot = { data: out.toDataURL(o.mime, .9).split(',')[1], width: out.width, height: out.height }
    releaseCanvas(out)
    return shot
  }

  async function base64(blob) {
    const url = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(blob) })
    return url.slice(url.indexOf(',') + 1)
  }

  // glb() hands its result to the global save(), which would start a browser download.
  async function exportGlb() {
    const original = window.save
    let blob
    window.save = b => { blob = b }
    try { await glb() } finally { window.save = original }
    return base64(blob)
  }

  // offset is the finished shift of a face bone; it does not depend on the proportions of the model.
  const exportJson = () => { solve(); return JSON.stringify({ state, pose, axes: 'Y up, Z forward',
    bones: rig.map(b => ({ name: b.name, parent: b.parent, position: sub(b.pos, [0, ground, 0]), rotation: b.q,
      ...(shiftable(b.name) && { offset: finished[b.name] ?? ZERO }) })) }, null, 2) }

  /**
   * Looks again at a square part of the photo, enlarged: the detectors miss faces and hands that are small
   * in a full-length shot. x, y are fractions of the photo, size is a fraction of its height.
   */
  function closer(engine, x, y, size) {
    const img = $('ref'), w = img.naturalWidth, h = img.naturalHeight, side = size * h, left = x * w - side / 2, top = y * h - side / 2
    const part = document.createElement('canvas'), g = part.getContext('2d')
    part.width = part.height = 768
    g.fillStyle = '#888'; g.fillRect(0, 0, 768, 768); g.imageSmoothingQuality = 'high'
    g.drawImage(img, -left * 768 / side, -top * 768 / side, w * 768 / side, h * 768 / side)
    const whole = list => list?.map(points => points.map(p => ({ ...p, x: (left + p.x * side) / w, y: (top + p.y * side) / h, z: p.z * side / w })))
    const r = engine.detect(part)
    const found = { ...r, landmarks: whole(r.landmarks), faceLandmarks: whole(r.faceLandmarks) }
    releaseCanvas(part)
    return found
  }

  async function recognise({ data, mime, name }) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)), before = $('ref').src
    const original = detector
    let body // the joints with their visibility, which analyze() drops
    const seen = i => body?.[i]?.visibility > .3
    /** Distance as a fraction of the height of the photo. */
    const apart = (a, b) => Math.hypot((a.x - b.x) * $('ref').naturalWidth / $('ref').naturalHeight, a.y - b.y)
    const looks = {
      Pose(engine, image) {
        const r = engine.detect(image)
        body = r.landmarks?.[0]
        return r
      },
      Face(engine, image) {
        const r = engine.detect(image)
        if (r.faceLandmarks?.length || !seen(0) || !seen(11) || !seen(12)) return r
        const neck = apart(body[0], { x: (body[11].x + body[12].x) / 2, y: (body[11].y + body[12].y) / 2 })
        for (const scale of [2.2, 1.6, 3]) {
          const near = closer(engine, body[0].x, body[0].y, neck * scale)
          if (near.faceLandmarks?.length) return near
        }
        return r
      },
      Hand(engine, image) {
        const r = engine.detect(image), landmarks = [...r.landmarks ?? []], worldLandmarks = [...r.worldLandmarks ?? []]
        for (const [wrist, elbow] of [[15, 13], [16, 14]]) {
          if (landmarks.length > 1 || !seen(wrist) || !seen(elbow)) continue
          const arm = Math.max(.05, apart(body[wrist], body[elbow])), here = p => apart(p[0], body[wrist]) < arm * .35
          if (landmarks.some(here)) continue
          const near = closer(engine, body[wrist].x, body[wrist].y, arm * 1.8), i = near.landmarks?.findIndex(here) ?? -1
          if (i >= 0) { landmarks.push(near.landmarks[i]); worldLandmarks.push(near.worldLandmarks[i]) }
        }
        return { ...r, landmarks, worldLandmarks }
      },
    }
    detector = async which => {
      const engine = await original(which)
      return { detect: image => looks[which](engine, image) }
    }
    try { await pick(new File([bytes], name, { type: mime })) } finally { detector = original }
    if ($('ref').src === before) throw Error(`Приложение не смогло открыть изображение ${name}`)
    // On failure analyze() substitutes the demo skeleton, which has no detector output.
    const recognised = !!refData && !!(refData.world || refData.left || refData.right || refData.expr)
    return { name, recognised, message: $('feedback').textContent, data: clone(refData), visibility: body?.map(p => p.visibility ?? 1), landmarks: body?.map(xyz),
      size: [$('ref').naturalWidth, $('ref').naturalHeight] }
  }

  /**
   * One photo is used as it is; several are merged into one pose that faces the way it does on the first.
   * yaws: known camera angles in degrees, one per photo; then the pose is turned to match them in render.
   */
  let remembered = [] // the photos of the last recognition, for comparing the model with them
  async function reference(files, transfer, yaws) {
    const photos = []
    // In reverse, so that the first photo is the one left in the window.
    for (const file of [...files].reverse()) photos.unshift(await recognise(file))
    const good = photos.filter(p => p.recognised)
    const report = photos.map(({ name, recognised, message, size, landmarks, visibility, data }) => ({ name, recognised, message, ...(recognised && { size, landmarks, visibility,
      world: data.world, hands: { left: data.left2, right: data.right2, leftWorld: data.left, rightWorld: data.right }, expression: data.expr, head: data.head }) }))
    if (!good.length) return { photos: report, transferred: false }
    if (yaws) photos.forEach((p, i) => { p.yaw = yaws[i] * Math.PI / 180 })
    let result = good[0].data
    if (files.length > 1 || yaws) {
      const merged = __views.merge(good)
      result = merged.pose
      merged.views.forEach((v, i) => { report[photos.indexOf(good[i])].view = v })
    }
    remembered = photos.map((p, i) => ({ ...files[i], size: p.size, landmarks: p.recognised ? p.landmarks : undefined, visibility: p.visibility, view: report[i].view,
      face: p.recognised ? p.data?.face : undefined, expression: p.recognised ? p.data?.expr : undefined, head: p.recognised ? p.data?.head : undefined })).filter(p => p.landmarks || p.face)
    result = { ...clone(result), source: { photos: report.filter(p => p.recognised).map(({ name, view }) => ({ name, ...(view && { yaw: view.yaw, pitch: view.pitch }) })) } }
    if (transfer) apply({}, result)
    return { photos: report, transferred: transfer, joints: result.world }
  }

  function status() {
    const list = controls()
    return { sex: state.sex, model: __models.nameOf(state.sex), base: !pose ? 'none' : pose.source ? 'known' : pose.sample ? 'sample' : pose.bones ? 'bones' : 'window', source: pose?.source,
      edits: list.filter(c => c.region !== 'general' && c.value !== c.default).length, undo: cursor, redo: stack.length - 1 - cursor }
  }

  /** The finished pose: every joint and where it points; positions are in metres above the floor. */
  const skeletonNow = () => Object.fromEntries(rig.map(b => [b.name, { at: sub(b.pos, [0, ground, 0]), front: rotate(b.q, Z), side: rotate(b.q, X), up: rotate(b.q, Y) }]))

  /** What +10 on each control of a body part does to a joint right now. The view is not touched. */
  function effects(regionId, side, joint, twistJoint) {
    const fields = regions.find(r => r.id === regionId).configs[side].filter(f => f.key !== 'weight'), at = name => sub((B[name] ?? B.Head).pos, [0, ground, 0])
    solve()
    const front = rotate(B.Spine2.q, Z), facing = Math.atan2(front[0], front[2])
    try {
      return fields.map(f => {
        const name = f.key === 'twist' ? twistJoint : joint, value = state[f.id], step = value + 10 > f.max ? -10 : 10
        const before = at(name)
        state[f.id] = value + step; solve()
        const moved = mul(sub(at(name), before), 10 / step)
        state[f.id] = value; solve()
        // In the frame of the chest: to the model's left, up, forward.
        return { id: f.id, label: f.label, unit: f.unit, value, joint: name, moved: rotate(axis(Y, -facing), moved) }
      })
    } finally { solve() }
  }

  const limits = ids => ids.map(id => { const f = regions.flatMap(r => Object.values(r.configs).flat()).find(f => f.id === id); return [f.min, f.max] })

  /** After a partial load the incoming pose is only a middle step: undo should skip it. */
  function forgetPrevious() {
    if (cursor < 1) return
    stack.splice(cursor - 1, 1)
    cursor--
    historyButtons()
  }

  return { photos: () => remembered, limits, toeTip, status, skeleton: skeletonNow, effects, controls, snapshot, apply, load, history, forgetPrevious, capture, exportGlb, exportJson, reference,
    defaults: () => clone(defaults), regions: () => regions.map(r => ({ id: r.id, title: r.title, group: r.group, paired: r.paired })) }
})()
