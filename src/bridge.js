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

  /** Loads a saved pose; see fromFile in pose.js. Returns how far the photo points alone would be from it. */
  function load(nextState, nextPose, bones, sex) {
    const next = __pose.fromFile(nextState, nextPose, bones, sex)
    apply(next.state, next.pose)
    return next.differs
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

  /** What a snapshot on disk keeps. */
  const content = () => clone({ state, pose, model: __models.nameOf(2) })

  // Every step of the history, also undo and redo, ends in historyButtons(): tell the server about it.
  // Called only after the server has put back the last pose, so that the example does not count as a change.
  let watching = false
  const nativeButtons = historyButtons
  historyButtons = function () {
    nativeButtons()
    if (watching) window.__poseformChanged?.(content())
  }

  /** Two saved poses on the model that is on screen: their bones and a picture with a row for each. */
  function compareVersions(list, shot) {
    const before = snapshot(), { sex, texture, bones } = state
    const show = v => { Object.assign(state, defaults, v.state, { sex, texture, bones }); pose = clone(v.pose); render() }
    try {
      const shown = list.map(v => {
        show(v)
        if (!drawData.every(Number.isFinite)) throw Error(`Поза ${v.title} даёт некорректную геометрию`)
        return { state: { ...state }, bones: __pose.bones() }
      })
      return { shown, shot: capture({ ...shot, columns: shot.views.length, views: list.flatMap(v => shot.views.map(w => ({ ...w, label: `${v.title} · ${w.label}`, show: () => show(v) }))) }) }
    } finally { Object.assign(state, before.state); pose = before.pose; render() }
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
        v.show?.()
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

  const exportJson = () => { solve(); return JSON.stringify({ state, pose, axes: 'Y up, Z forward', bones: __pose.bones() }, null, 2) }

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

  /** What a snapshot lacks: the steps of the history and the photos. For closing the page and opening it again. */
  const session = () => clone({ stack, cursor, photos: remembered })

  /** Puts back what session() gave. The pose of its current step must already be on the model. */
  function resume(saved) {
    stack.splice(0, stack.length, ...saved.stack)
    cursor = saved.cursor
    remembered = saved.photos
    historyButtons()
  }

  return { session, resume, photos: () => remembered, limits, toeTip: __pose.toeTip, status, skeleton: skeletonNow, effects, controls, snapshot, content, watch: () => { watching = true }, compareVersions, apply, load, history, forgetPrevious, capture, exportGlb, exportJson, reference,
    defaults: () => clone(defaults), regions: () => regions.map(r => ({ id: r.id, title: r.title, group: r.group, paired: r.paired })) }
})()
