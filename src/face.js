// Fits the face controls so the rendered model shows the expression of the last face photo.
// A classic script injected after compare.js; it adds refineFace to window.__poseform.
Object.assign(window.__poseform, (() => {
  // Jaw and lip opening stay out: a closed mouth on the photo is easy to "match" by parting the lips a little.
  const IDS = ['mouth__smile', 'corner_L_height', 'corner_R_height', 'corner_L_width', 'corner_R_width',
    'brow_L_inner', 'brow_L_middle', 'brow_L_outer', 'brow_R_inner', 'brow_R_middle', 'brow_R_outer', 'brow_L_knit', 'brow_R_knit',
    'eye_L_close', 'eye_R_close', 'eye_L_squint', 'eye_R_squint', 'look__horizontal', 'look__vertical']
  // smile L/R, mouth width and opening, three heights and the span of each brow, eye opening, gaze.
  const WEIGHT = [3, 3, 1.2, 1.4, 2.2, 2.6, 2.2, .4, 2.2, 2.6, 2.2, .4, 1.3, 1.3, 1, 1]
  const releaseCanvas = canvas => { canvas.width = canvas.height = 0 }
  const xy = p => Array.isArray(p) ? p : [p.x, p.y]

  async function bitmapOf(data, mime) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    return createImageBitmap(new Blob([bytes], { type: mime }))
  }

  /** Face points in a frame that does not depend on crop, roll or picture size: origin between the eyes, x along them. */
  function shape(face, aspect) {
    if (!face || face.length < 468) return null
    const raw = i => { const p = xy(face[i]); return [p[0] * aspect, p[1]] }
    const left = raw(33), right = raw(263), mid = [(left[0] + right[0]) / 2, (left[1] + right[1]) / 2]
    const dx = right[0] - left[0], dy = right[1] - left[1], span = Math.hypot(dx, dy) || 1, c = dx / span, s = dy / span
    const point = i => { const [x, y] = raw(i); return [((x - mid[0]) * c + (y - mid[1]) * s) / span, (-(x - mid[0]) * s + (y - mid[1]) * c) / span] }
    const brow = (outer, middle, inner, lid) => { const o = point(outer), m = point(middle), n = point(inner), e = point(lid); return [e[1] - o[1], e[1] - m[1], e[1] - n[1], Math.abs(n[0] - o[0])] }
    const pair = (a, b) => point(a)[0] < point(b)[0] ? [a, b] : [b, a]
    const [mouthL, mouthR] = pair(61, 291), lip = (point(13)[1] + point(14)[1]) / 2
    const [browL, browR] = point(70)[0] < point(300)[0] ? [[70, 105, 107, 159], [300, 334, 336, 386]] : [[300, 334, 336, 386], [70, 105, 107, 159]]
    const [eyeL, eyeR] = point(33)[0] < point(263)[0] ? [[159, 145, 33, 133, 468], [386, 374, 263, 362, 473]] : [[386, 374, 263, 362, 473], [159, 145, 33, 133, 468]]
    const open = ([upper, lower]) => Math.hypot(...point(upper).map((v, i) => v - point(lower)[i]))
    const gaze = ([, , outer, inner, iris]) => (point(iris)[0] - point(outer)[0]) / ((point(inner)[0] - point(outer)[0]) || 1)
    const values = [lip - point(mouthL)[1], lip - point(mouthR)[1], point(mouthR)[0] - point(mouthL)[0], point(14)[1] - point(13)[1],
      ...brow(...browL), ...brow(...browR), open(eyeL), open(eyeR)]
    if (face.length > 473) values.push(gaze(eyeL), gaze(eyeR))
    return values
  }

  const cost = (seen, wanted) => {
    let sum = 0, n = 0
    for (let i = 0; i < wanted.length; i++) { const w = WEIGHT[i] ?? 1, d = (seen[i] - wanted[i]) * w; sum += d * d; n += w }
    const opened = Math.max(0, seen[3] - wanted[3] - .006)
    return Math.sqrt(sum / n) + opened * 4
  }
  /** Nose, chin, forehead and cheeks: they turn with the head and barely move with the expression. */
  function outline(face, aspect) {
    if (!face || face.length < 468) return null
    const raw = i => { const p = xy(face[i]); return [p[0] * aspect, p[1]] }
    const left = raw(33), right = raw(263), mid = [(left[0] + right[0]) / 2, (left[1] + right[1]) / 2]
    const dx = right[0] - left[0], dy = right[1] - left[1], span = Math.hypot(dx, dy) || 1, c = dx / span, s = dy / span
    const point = i => { const [x, y] = raw(i); return [((x - mid[0]) * c + (y - mid[1]) * s) / span, (-(x - mid[0]) * s + (y - mid[1]) * c) / span] }
    return [1, 152, 10, 234, 454].flatMap(point)
  }
  const apart = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]))
  const named = seen => seen && ({ smile: (seen[0] + seen[1]) / 2, brow: (seen[5] + seen[9]) / 2, mouth: seen[3] })

  async function detect(canvas) {
    const engine = await detector('Face')
    return engine.detect(canvas).faceLandmarks?.[0] ?? null
  }

  async function faceOfPhoto(photo) {
    if (photo.face?.length >= 468) return { face: photo.face, aspect: photo.size ? photo.size[0] / photo.size[1] : 1 }
    const image = await bitmapOf(photo.data, photo.mime)
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height
    canvas.getContext('2d').drawImage(image, 0, 0)
    const aspect = image.width / image.height
    image.close()
    const found = await detect(canvas)
    releaseCanvas(canvas)
    return found ? { face: found, aspect } : null
  }

  /** The head, large enough for the face detector, from one camera. */
  async function look(yaw, pitch) {
    const shot = __poseform.capture({ width: 640, height: 640, columns: 1, views: [{ yaw, pitch, label: '' }], zoom: 1.6,
      grid: false, floor: false, labels: false, skeleton: false, focus: { region: 'head', side: 'both' }, background: '#8a8d92', mime: 'image/png' })
    const image = await bitmapOf(shot.data, 'image/png')
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 640
    canvas.getContext('2d').drawImage(image, 0, 0)
    image.close()
    const found = await detect(canvas)
    releaseCanvas(canvas)
    return found
  }

  async function cameraFor(photo, face, aspect) {
    const wanted = outline(face, aspect)
    const guess = photo.view ? [[photo.view.yaw, photo.view.pitch]] : []
    const search = [-24, -16, -8, 0, 8, 16, 24].flatMap(yaw => [-4, 2, 8].map(pitch => [yaw, pitch]))
    let best = null
    const consider = async (yaw, pitch) => {
      const seen = await look(yaw, pitch), line = seen && outline(seen, 1), expr = seen && shape(seen, 1)
      if (!line || !expr) return
      const error = apart(line, wanted)
      if (!best || error < best.error) best = { yaw, pitch, seen: expr, error }
    }
    for (const [yaw, pitch] of guess) await consider(yaw, pitch)
    // A body photo already knows the camera. A close-up does not: pick the view where the head sits as on the picture.
    if (!best || best.error > .18) for (const [yaw, pitch] of search) await consider(yaw, pitch)
    return best
  }

  function source() {
    if (state.mirror) throw Error('Поза отражена (mirror): мимику с фото подогнать нельзя')
    const photos = __poseform.photos().filter(p => p.face || p.expression)
    if (!photos.length) throw Error('Нет лица на фото. Сначала вызовите load_reference')
    // The photo the expression was taken from: the one looking most nearly into the camera.
    return photos.reduce((best, p) => Math.hypot(p.head?.[0] ?? 0, p.head?.[1] ?? 1) < Math.hypot(best.head?.[0] ?? 0, best.head?.[1] ?? 1) ? p : best)
  }

  async function refineFace(extra) {
    if (state.mirror) throw Error('Поза отражена (mirror): мимику с фото подогнать нельзя')
    const photo = extra ?? source()
    const found = await faceOfPhoto(photo)
    const wanted = found && shape(found.face, found.aspect)
    if (!wanted) throw Error('На фото не видно лица целиком')
    const camera = await cameraFor(photo, found.face, found.aspect)
    if (!camera) throw Error('Распознавание не нашло лицо модели на рендере')
    const limits = __poseform.limits(IDS), saved = { ...state }, start = IDS.map(id => state[id]), whole = model
    const set = v => IDS.forEach((id, i) => { state[id] = v[i] })
    async function measure(v) {
      set(v); render()
      const seen = shape(await look(camera.yaw, camera.pitch), 1)
      return { v: [...v], seen, error: seen ? cost(seen, wanted) : Infinity }
    }
    let first, best
    try {
      first = best = await measure(start)
      if (!first.seen) throw Error('Распознавание не нашло лицо модели на рендере')
      for (let round = 0; round < 5; round++) {
        const base = best.seen ? best : await measure(best.v)
        if (!base.seen) break
        const step = 8, columns = []
        for (let i = 0; i < IDS.length; i++) {
          const dir = best.v[i] + step <= limits[i][1] ? step : -step, moved = [...best.v]
          moved[i] += dir
          const seen = (await measure(moved)).seen
          columns.push(seen ? seen.map((x, k) => (x - base.seen[k]) / dir) : base.seen.map(() => 0))
        }
        // Which slider steps bring the rendered face toward the photo. A slider moves a landmark by a few thousandths,
        // so the damping follows that scale instead of a fixed number that would freeze every step.
        const n = IDS.length, err = wanted.map((x, k) => x - base.seen[k])
        const H = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => columns[i].reduce((s, _, k) => s + (WEIGHT[k] ?? 1) * columns[i][k] * columns[j][k], 0)))
        const g = columns.map((column, i) => [column.reduce((s, _, k) => s + (WEIGHT[k] ?? 1) * column[k] * err[k], 0)])
        // The sliders are not linear: on a tilted face a bold step overshoots. Then a more careful one is tried, which also turns towards what helps most.
        let closer = null
        for (const damping of [.08, .5, 3, 15]) {
          const A = H.map(row => [...row]), b = g.map(([x]) => [x])
          for (let i = 0; i < n; i++) { const scale = Math.max(H[i][i], 1e-8); A[i][i] += scale * damping; b[i][0] -= scale * .03 * (best.v[i] - start[i]) }
          const delta = __views.linear(A, b).flat()
          if (delta.some(x => !Number.isFinite(x))) break
          const next = best.v.map((x, i) => Math.round(clamp(x + clamp(delta[i], -45, 45), ...limits[i])))
          if (next.every((x, i) => x === best.v[i])) break
          const tried = await measure(next)
          if (tried.error < best.error) { closer = tried; break }
        }
        if (!closer) break
        const gain = best.error - closer.error
        best = closer
        if (gain < .001) break
      }
    } finally { model = whole; Object.assign(state, saved); render() }
    const better = best.error < first.error * .97 && best.error < first.error - .002
    if (better) __poseform.apply(Object.fromEntries(IDS.map((id, i) => [id, best.v[i]])))
    return { better, photo: photo.name, yaw: camera.yaw, pitch: camera.pitch, error: [first.error, better ? best.error : first.error],
      before: named(first.seen), after: named(better ? best.seen : first.seen), target: named(wanted),
      changed: better ? Object.fromEntries(IDS.map((id, i) => [id, best.v[i]]).filter(([, v], i) => v !== start[i])) : {} }
  }

  return { refineFace }
})())
