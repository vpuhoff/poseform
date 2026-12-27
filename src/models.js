// Custom models for Poseform: COLLADA (.dae) with the Sims 4 rig plus loose texture images.
// A classic script injected before bridge.js. It replaces a few of the app's global functions
// (geometry, glb, ondrop) at run time; Poseform.html stays unmodified.
// A loaded model is state.sex === 2, so the model buttons, history and saved poses work as they are.
// The server also puts a model in place of the built-in male one, state.sex === 1.
window.__models = (() => {
  const MALE = 1, CUSTOM = 2, ROLES = ['diffuse', 'normal', 'specular'] // the app's texture units, in order
  const TITLES = { diffuse: 'цвет', normal: 'нормали', specular: 'блики' }
  const IMAGE = /\.(png|jpe?g|webp)$/i, NEUTRAL = { diffuse: [255, 255, 255], normal: [128, 128, 255], specular: [0, 0, 0] }
  const slots = {} // loaded models by state.sex

  // ---------- COLLADA ----------
  const kids = (el, tag) => [...el.children].filter(c => c.localName === tag)
  const kid = (el, tag) => kids(el, tag)[0]
  const all = (el, tag) => [...el.getElementsByTagNameNS('*', tag)]
  const words = el => el ? el.textContent.trim().split(/\s+/).filter(Boolean) : []
  const numbers = el => Float64Array.from(words(el), Number)
  const boneName = s => s.replace(/^b__/, '').replace(/__$/, '')
  const baseName = s => s.split(/[\\/]/).pop()
  const stem = s => baseName(s).replace(/\.[^.]+$/, '').toLowerCase()

  // 4×4 matrices, row-major as COLLADA writes them.
  const ONE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const times = (a, b) => ONE.map((_, i) => [0, 1, 2, 3].reduce((s, k) => s + a[(i & ~3) + k] * b[4 * k + (i & 3)], 0))
  const point = (m, [x, y, z]) => [0, 4, 8].map(r => m[r] * x + m[r + 1] * y + m[r + 2] * z + m[r + 3])
  function invert(m) {
    const a = [m[0], m[4], m[8]], b = [m[1], m[5], m[9]], c = [m[2], m[6], m[10]], t = [m[3], m[7], m[11]]
    const det = dot(a, cross(b, c))
    if (!(Math.abs(det) > 1e-12)) throw Error('в файле вырожденная матрица кости')
    return [...[cross(b, c), cross(c, a), cross(a, b)].flatMap(r => { r = mul(r, 1 / det); return [...r, -dot(r, t)] }), 0, 0, 0, 1]
  }
  /** Transposed inverse of the 3×3 part: keeps normals right under uneven scale. */
  function normalMatrix(m) {
    const i = invert(m)
    return [i[0], i[4], i[8], 0, i[1], i[5], i[9], 0, i[2], i[6], i[10], 0, 0, 0, 0, 1]
  }

  function open(text) {
    const doc = new DOMParser().parseFromString(text.replace(/^\uFEFF/, ''), 'application/xml')
    if (doc.getElementsByTagName('parsererror').length) throw Error('Файл повреждён: это не корректный XML')
    if (doc.documentElement.localName !== 'COLLADA') throw Error('Это не файл COLLADA (.dae)')
    const ids = new Map([...doc.querySelectorAll('[id]')].map(e => [e.getAttribute('id'), e]))
    return { root: doc.documentElement, ref: url => ids.get(decodeURIComponent((url || '').replace(/^#/, ''))) }
  }

  /** Image file names that the materials refer to, by role. */
  function referenced({ root }) {
    const found = {}
    for (const effect of all(root, 'effect')) {
      const params = new Map(all(effect, 'newparam').map(p => [p.getAttribute('sid'), p]))
      const resolve = sid => {
        for (let hops = 0; params.has(sid) && hops < 4; hops++) {
          const p = params.get(sid), next = all(p, 'source')[0] || all(p, 'init_from')[0] || all(p, 'instance_image')[0]
          sid = next?.getAttribute('url')?.slice(1) || next?.textContent.trim()
        }
        const image = all(root, 'image').find(i => i.getAttribute('id') === sid), from = image && all(image, 'init_from')[0]
        let path = from?.textContent.trim()
        try { path = path && decodeURIComponent(path) } catch { /* a stray % in the name */ }
        return path && baseName(path)
      }
      for (const [role, tags] of [['diffuse', ['diffuse']], ['specular', ['specular']], ['normal', ['bump', 'normal']]])
        for (const el of tags.flatMap(t => all(effect, t))) {
          const texture = all(el, 'texture')[0], name = texture && resolve(texture.getAttribute('texture'))
          if (name) (found[role] ??= new Set()).add(name)
        }
    }
    return Object.fromEntries(Object.entries(found).map(([k, v]) => [k, [...v]]))
  }

  function roleByName(name) {
    const s = stem(name)
    if (/spec|gloss/.test(s)) return 'specular'
    if (/norm|nrm|bump/.test(s)) return 'normal'
    if (/diff|albedo|colou?r/.test(s)) return 'diffuse'
  }

  /**
   * Which file is which texture. The names in the .dae win, then words such as "normal" in a file name.
   * nearby: the files merely lie in the same folder, so an unrelated name must not be picked up.
   */
  function match(dae, name, files, nearby) {
    const refs = referenced(dae), images = files.filter(f => IMAGE.test(f)), result = {}
    for (const role of ROLES) {
      const wanted = (refs[role] || []).map(stem)
      const hit = images.find(f => wanted.includes(stem(f)))
      if (hit) result[role] = hit
    }
    const free = () => images.filter(f => !Object.values(result).includes(f) && (!nearby || stem(f).startsWith(stem(name))))
    for (const f of free()) { const role = roleByName(f); if (role) result[role] ??= f }
    const rest = free().filter(f => !roleByName(f))
    if (!result.diffuse && rest.length === 1) result.diffuse = rest[0]
    return result
  }

  function triangles(mesh, warn) {
    const out = []
    for (const p of mesh.children) {
      if (!['triangles', 'polylist', 'polygons'].includes(p.localName)) {
        if (['trifans', 'tristrips'].includes(p.localName)) warn('ленты треугольников (tristrips, trifans) пропущены')
        continue
      }
      const inputs = kids(p, 'input').map(i => ({ semantic: i.getAttribute('semantic'), offset: +i.getAttribute('offset'), set: +(i.getAttribute('set') || 0), source: i.getAttribute('source') }))
      const stride = Math.max(...inputs.map(i => i.offset)) + 1
      const lists = kids(p, 'p').map(numbers)
      const counts = p.localName === 'polylist' ? [numbers(kid(p, 'vcount'))]
        : lists.map(l => p.localName === 'polygons' ? [l.length / stride] : new Array(l.length / stride / 3).fill(3))
      const corners = []
      lists.forEach((list, n) => {
        let start = 0
        for (const count of counts[n]) {
          for (let k = 1; k < count - 1; k++) corners.push(...[0, k, k + 1].map(c => list.subarray((start + c) * stride, (start + c + 1) * stride)))
          start += count
        }
      })
      out.push({ inputs, corners })
    }
    return out
  }

  /** Everything ends up as in the app: Y up, Z forward, metres, bones with identity rest rotation. */
  function parse(dae) {
    const { root, ref } = dae, warnings = new Set(), warn = s => warnings.add(s)
    const asset = kid(root, 'asset'), unit_ = Number(asset && kid(asset, 'unit')?.getAttribute('meter')) || 1
    const up = (asset && kid(asset, 'up_axis')?.textContent.trim()) || 'Y_UP'
    const turnUp = up === 'Z_UP' ? [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1] : up === 'X_UP' ? [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] : ONE
    const toApp = turnUp.map((v, i) => i < 12 ? v * unit_ : v)

    const sources = new Map()
    const source = url => {
      if (!sources.has(url)) {
        const el = ref(url)
        if (!el) throw Error(`в файле нет данных ${url}`)
        const accessor = all(el, 'accessor')[0], array = [...el.children].find(c => /_array$/.test(c.localName))
        sources.set(url, { data: array?.localName === 'float_array' ? numbers(array) : words(array), stride: +(accessor?.getAttribute('stride') || 1), offset: +(accessor?.getAttribute('offset') || 0) })
      }
      return sources.get(url)
    }
    const read = (s, i, n) => { const at = s.offset + i * s.stride; return Array.from(s.data.slice(at, at + n)) }

    // Scene: world matrices of the joints and the skinned meshes in use.
    const joints = new Map(), bySid = new Map(), skins = []
    function local(node) {
      let m = ONE
      for (const e of node.children) {
        const v = ['matrix', 'translate', 'rotate', 'scale'].includes(e.localName) ? numbers(e) : null
        if (!v) continue
        if (e.localName === 'matrix') m = times(m, v)
        else if (e.localName === 'translate') m = times(m, [1, 0, 0, v[0], 0, 1, 0, v[1], 0, 0, 1, v[2], 0, 0, 0, 1])
        else if (e.localName === 'scale') m = times(m, [v[0], 0, 0, 0, 0, v[1], 0, 0, 0, 0, v[2], 0, 0, 0, 0, 1])
        else {
          const q = axis(unit([v[0], v[1], v[2]]), v[3] * Math.PI / 180), [a, b, c] = [X, Y, Z].map(e => rotate(q, e))
          m = times(m, [a[0], b[0], c[0], 0, a[1], b[1], c[1], 0, a[2], b[2], c[2], 0, 0, 0, 0, 1])
        }
      }
      return m
    }
    function walk(node, world, parent) {
      const m = times(world, local(node))
      if (node.getAttribute('type') === 'JOINT') {
        const name = boneName(node.getAttribute('sid') || node.getAttribute('name') || node.getAttribute('id') || '')
        joints.set(name, { world: m, parent }); parent = name
        for (const key of ['sid', 'name', 'id']) if (node.getAttribute(key)) bySid.set(node.getAttribute(key), name)
      }
      for (const i of kids(node, 'instance_controller')) skins.push([node, ref(i.getAttribute('url'))])
      if (kid(node, 'instance_geometry')) warn(`«${node.getAttribute('name') || node.id}» не привязан к костям и пропущен`)
      for (const c of kids(node, 'node')) walk(c, m, parent)
    }
    const sceneUrl = all(root, 'instance_visual_scene')[0]?.getAttribute('url')
    const scene = (sceneUrl && ref(sceneUrl)) || all(root, 'visual_scene')[0]
    if (!scene) throw Error('В файле нет сцены')
    for (const n of kids(scene, 'node')) walk(n, ONE, null)
    if (!skins.length) throw Error('В файле нет мешей, привязанных к скелету')

    // The bind pose comes from the skins; joints no skin uses are carried over from the scene.
    const bind = new Map(), loaded = []
    for (const [node, controller] of skins) {
      const skin = controller && kid(controller, 'skin'), mesh = skin && kid(ref(skin.getAttribute('source')) || skin, 'mesh')
      if (!mesh) { warn(`«${node.getAttribute('name') || node.id}» без обычной сетки и пропущен`); continue }
      const input = (el, semantic) => kids(el, 'input').find(i => i.getAttribute('semantic') === semantic)
      const jointsEl = kid(skin, 'joints'), names = source(input(jointsEl, 'JOINT').getAttribute('source')).data.map(n => bySid.get(n) ?? boneName(n))
      const inverse = source(input(jointsEl, 'INV_BIND_MATRIX').getAttribute('source'))
      names.forEach((n, i) => { if (!bind.has(n)) bind.set(n, invert(read(inverse, i, 16))) })
      loaded.push({ name: node.getAttribute('name') || controller.id, skin, mesh, names, input })
    }
    const anchor = [...bind.keys()].find(n => joints.has(n))
    const sceneToBind = anchor ? times(bind.get(anchor), invert(joints.get(anchor).world)) : ONE
    const rest = new Map()
    for (const [n, j] of joints) rest.set(n, point(toApp, point(times(sceneToBind, j.world), [0, 0, 0])))
    for (const [n, m] of bind) rest.set(n, point(toApp, [m[3], m[7], m[11]]))

    const index = new Map(rig.map((b, i) => [b.name, i]))
    const required = ['ROOT_bind', 'Pelvis', 'Spine0', 'Spine1', 'Spine2', 'Neck', 'Head', ...['L_', 'R_'].flatMap(s => ['Clavicle', 'UpperArm', 'Forearm', 'Hand', 'Thigh', 'Calf', 'Foot', 'Toe', ...digits.flatMap(d => [0, 1, 2].map(i => d + i))].map(n => s + n))]
    const missing = required.filter(n => !rest.has(n))
    if (missing.length) throw Error(`Скелет не похож на риг Sims 4: нет костей ${missing.slice(0, 6).map(n => `b__${n}__`).join(', ')}${missing.length > 6 ? ` и ещё ${missing.length - 6}` : ''}`)
    const rests = []
    let guessed = 0
    rig.forEach((b, i) => {
      if (!rest.has(b.name)) guessed++
      rests[i] = rest.get(b.name) ?? (rig[b.parent] ? add(rests[b.parent], sub(b.r, rig[b.parent].r)) : b.r)
    })
    if (guessed) warn(`костей нет в файле, взяты из встроенной модели: ${guessed}`)
    /** A bone the app does not know follows its closest known ancestor. */
    const boneIndex = name => {
      const from = name
      while (name && !index.has(name)) name = joints.get(name)?.parent
      if (from !== name) warn(`лишняя кость ${from} следует за ${name || 'корнем'}`)
      return index.get(name) ?? 0
    }

    const verts = [], idx = [], meshes = []
    for (const { name, skin, mesh, names, input } of loaded) {
      const before = idx.length
      const shape = times(toApp, kid(skin, 'bind_shape_matrix') ? numbers(kid(skin, 'bind_shape_matrix')) : ONE), normals = normalMatrix(shape)
      const weights = kid(skin, 'vertex_weights'), jointAt = +input(weights, 'JOINT').getAttribute('offset'), weightAt = +input(weights, 'WEIGHT').getAttribute('offset')
      const values = source(input(weights, 'WEIGHT').getAttribute('source')), v = numbers(kid(weights, 'v'))
      const step = Math.max(...kids(weights, 'input').map(i => +i.getAttribute('offset'))) + 1, bones = names.map(boneIndex)
      let at = 0
      const influences = Array.from(numbers(kid(weights, 'vcount')), count => {
        const sum = new Map()
        for (let k = 0; k < count; k++, at += step) {
          const bone = v[at + jointAt] < 0 ? 0 : bones[v[at + jointAt]], w = read(values, v[at + weightAt], 1)[0]
          if (w > 0) sum.set(bone, (sum.get(bone) || 0) + w)
        }
        const top = [...sum].sort((a, b) => b[1] - a[1]).slice(0, 4), total = top.reduce((s, [, w]) => s + w, 0)
        return total ? top.flatMap(([b, w]) => [b, w / total]) : [0, 1]
      })
      const vertices = Object.fromEntries(kids(kid(mesh, 'vertices'), 'input').map(i => [i.getAttribute('semantic'), i.getAttribute('source')]))
      const positions = source(vertices.POSITION)
      for (const { inputs, corners } of triangles(mesh, warn)) {
        const vertexAt = inputs.find(i => i.semantic === 'VERTEX').offset
        const normal = inputs.find(i => i.semantic === 'NORMAL') ?? (vertices.NORMAL && { offset: vertexAt, source: vertices.NORMAL })
        const uv = inputs.filter(i => i.semantic === 'TEXCOORD').sort((a, b) => a.set - b.set)[0] ?? (vertices.TEXCOORD && { offset: vertexAt, source: vertices.TEXCOORD })
        const ns = normal && source(normal.source), uvs = uv && source(uv.source), seen = new Map()
        if (!uv) warn(`у «${name}» нет UV, текстура не ляжет`)
        const first = idx.length
        for (const c of corners) {
          const key = `${c[vertexAt]},${normal ? c[normal.offset] : ''},${uv ? c[uv.offset] : ''}`
          let i = seen.get(key)
          if (i === undefined) {
            const [s, t] = uv ? read(uvs, c[uv.offset], 2) : [0, 0]
            i = verts.push({ v: point(shape, read(positions, c[vertexAt], 3)), n: normal ? unit(point(normals, read(ns, c[normal.offset], 3))) : [0, 0, 0],
              uv: [s, 1 - t], skin: influences[c[vertexAt]] ?? [0, 1], group: name }) - 1
            seen.set(key, i)
          }
          idx.push(i)
        }
        if (!normal) {
          for (let k = first; k < idx.length; k += 3) {
            const [a, b, c] = idx.slice(k, k + 3).map(i => verts[i]), n = cross(sub(b.v, a.v), sub(c.v, a.v))
            for (const p of [a, b, c]) p.n = add(p.n, n)
          }
          for (const i of seen.values()) verts[i].n = unit(verts[i].n)
        }
      }
      meshes.push({ name, triangles: (idx.length - before) / 3 })
    }
    if (!idx.length) throw Error('В файле нет треугольников')
    if (verts.length > 65535) throw Error(`Слишком подробная модель: ${verts.length} вершин, приложение рисует не больше 65535`)
    if (!verts.every(p => [...p.v, ...p.n, ...p.uv].every(Number.isFinite))) throw Error('В файле повреждены координаты вершин')
    const height = verts.reduce((m, p) => Math.max(m, p.v[1]), -Infinity) - verts.reduce((m, p) => Math.min(m, p.v[1]), Infinity)
    if (height < .3 || height > 3.5) warn(`необычный рост модели: ${height.toFixed(2)} м, проверьте единицы в файле`)
    const colours = referenced(dae).diffuse || []
    if (colours.length > 1) warn(`материалы ссылаются на несколько цветных текстур (${colours.join(', ')}), приложение использует одну`)
    return { verts, indices: new Uint16Array(idx), rests, meshes, height, warnings: [...warnings] }
  }

  // ---------- Textures ----------
  const builtin = gl && ROLES.map((_, i) => { gl.activeTexture(gl.TEXTURE0 + i); return gl.getParameter(gl.TEXTURE_BINDING_2D) })
  const builtinSampler = gl ? null : textures[0]
  const bindTextures = set => set.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t) })

  async function decode(file) {
    const options = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }
    try {
      const image = await createImageBitmap(file, options)
      if (!gl) return image
      // WebGL 1 has mipmaps only for power-of-two sizes.
      const limit = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE)), pot = n => Math.min(limit, 2 ** Math.round(Math.log2(n)))
      const w = pot(image.width), h = pot(image.height)
      if (w === image.width && h === image.height) return image
      image.close()
      return await createImageBitmap(file, { ...options, resizeWidth: w, resizeHeight: h, resizeQuality: 'high' })
    } catch { throw Error(`Не удалось открыть текстуру ${file.name}`) }
  }
  function texture(image, colour) {
    const t = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t)
    if (image) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([...colour, 255]))
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.generateMipmap(gl.TEXTURE_2D)
    return t
  }
  function canvasOf(image) {
    const c = document.createElement('canvas'); c.width = image.width; c.height = image.height
    c.getContext('2d').drawImage(image, 0, 0)
    return c
  }
  function sampler(image) {
    if (!image) return () => NEUTRAL.diffuse
    const { width, height } = image, canvas = canvasOf(image)
    const p = canvas.getContext('2d').getImageData(0, 0, width, height).data
    canvas.width = canvas.height = 0
    return ([u, v]) => { const i = 4 * (clamp(Math.floor(v * height), 0, height - 1) * width + clamp(Math.floor(u * width), 0, width - 1)); return [p[i], p[i + 1], p[i + 2]] }
  }

  // ---------- The app ----------
  const builtinGeometry = geometry, builtinGlb = glb
  geometry = function () {
    if (state.sex === CUSTOM && !slots[CUSTOM]) state.sex = 0
    const own = slots[state.sex]
    if (own) {
      prepared = state.sex; model = own.verts; indices = own.indices
      rig.forEach((b, i) => { b.rest = own.rests[i] })
    } else builtinGeometry()
    if (gl) bindTextures(own ? own.gl : builtin)
    else textures[0] = own ? own.sampler : builtinSampler
  }
  // The exporter embeds files[0] as a PNG.
  glb = async function () {
    const own = slots[state.sex]
    if (!own) return builtinGlb()
    const original = files[0], textured = state.texture
    files[0] = own.png
    if (!own.png) state.texture = false
    try { await builtinGlb() } finally { files[0] = original; state.texture = textured }
  }

  /**
   * Puts a model in the slot; the pose stays. Leaves the previous model in place on any error.
   * A custom model is shown at once, the male one waits for its button.
   */
  async function install(source, chosen, slot = CUSTOM) {
    const parsed = source === slots[slot]?.source ? slots[slot] : parse(source.dae)
    const images = await Promise.all(ROLES.map(r => chosen[r] && decode(chosen[r])))
    let png = null, next
    try {
      if (chosen.diffuse) png = URL.createObjectURL(chosen.diffuse.type === 'image/png' ? chosen.diffuse
        : await new Promise(ok => {
          const canvas = canvasOf(images[0])
          canvas.toBlob(blob => { canvas.width = canvas.height = 0; ok(blob) }, 'image/png')
        }))
      next = { ...parsed, source, chosen, png, verts: parsed.verts.map(({ color, ...v }) => v) }
      if (gl) next.gl = images.map((image, i) => texture(image, NEUTRAL[ROLES[i]])); else next.sampler = sampler(images[0])
    } finally { for (const image of images) image?.close() }
    const previous = slots[slot], sex = state.sex
    const dispose = m => { if (m?.png) URL.revokeObjectURL(m.png); if (gl) m?.gl.forEach(t => gl.deleteTexture(t)) }
    try {
      slots[slot] = next; prepared = undefined; state.sex = slot
      render()
      if (!drawData.every(Number.isFinite)) throw Error('модель даёт некорректную геометрию')
    } catch (e) {
      slots[slot] = previous; prepared = undefined; state.sex = sex; render(); dispose(next)
      throw e
    }
    dispose(previous)
    if (slot === CUSTOM) record(); else state.sex = sex
    card(slot)
    return describe(slots[slot])
  }

  function describe(custom) {
    const textures = Object.fromEntries(ROLES.map(r => [r, custom.chosen[r]?.name ?? null])), refs = referenced(custom.source.dae)
    return { name: custom.source.name, meshes: custom.meshes, vertices: custom.verts.length, height: custom.height, warnings: custom.warnings, textures,
      missing: ROLES.filter(r => !textures[r]).map(r => TITLES[r] + (refs[r] ? ` (${refs[r].join(', ')})` : '')) }
  }

  async function load(files) {
    const custom = slots[CUSTOM]
    const daes = files.filter(f => /\.dae$/i.test(f.name)), images = files.filter(f => IMAGE.test(f.name))
    if (daes.length > 1) throw Error('Выберите один файл .dae')
    if (!daes.length && !custom) throw Error('Нужен файл .dae: выберите его вместе с текстурами')
    if (!daes.length && !images.length) throw Error('Текстуры нужны в PNG, JPG или WebP')
    const source = daes.length ? { name: daes[0].name, dae: open(await daes[0].text()) } : custom.source
    const names = match(source.dae, source.name, images.map(f => f.name), false)
    const chosen = Object.fromEntries(Object.entries(names).map(([r, n]) => [r, images.find(f => f.name === n)]))
    if (!daes.length && !Object.keys(chosen).length) throw Error('Непонятно, где какая текстура: добавьте в имена diffuse, normal или specular')
    return install(source, daes.length ? chosen : { ...custom.chosen, ...chosen })
  }

  // ---------- Window ----------
  const models = document.querySelector('.models')
  models.insertAdjacentHTML('afterend', `<input type="file" id="modelFile" multiple hidden accept=".dae,.png,.jpg,.jpeg,.webp">
<style>#modelLoad{margin-top:12px}@media(min-width:621px) and (max-width:900px){#modelLoad{grid-column:1;grid-row:3;align-self:start}}</style>
<div id="modelLoad"><button class="wide secondary" id="modelUpload">${icon('Upload')}Загрузить модель</button>
<div class="hint" id="modelHint">.dae вместе с текстурами, можно перетащить</div></div>`)
  function card(slot) {
    const { name } = slots[slot].source
    let button = models.querySelector(`[data-sex="${slot}"]`)
    if (!button) {
      button = document.createElement('button'); button.dataset.sex = CUSTOM
      button.innerHTML = `<canvas></canvas><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span><i>${icon('Check')}</i>`
      button.onclick = () => edit({ sex: CUSTOM })
      models.append(button)
    }
    button.title = name
    if (slot === CUSTOM) button.querySelector('span').textContent = name.replace(/\.dae$/i, '')
    // A portrait in the neutral pose, framed like the built-in ones; the app's state is put back at once.
    const saved = { state: { ...state }, pose, camera: { ...camera }, tracked }
    try {
      Object.assign(state, defaults, { sex: slot, texture: slot === CUSTOM }); pose = null; tracked = null
      upload(); camera.yaw = -.36; camera.pitch = .025
      W = 360; H = 300; scale = 840; ox = 180; oy = scale * (B.Head.rest[1] - ground + .246)
      paint(true)
      const c = button.querySelector('canvas'); c.width = W; c.height = H; c.getContext('2d').drawImage($('scene'), 0, 0, W, H)
    } finally { Object.assign(state, saved.state); pose = saved.pose; Object.assign(camera, saved.camera); tracked = saved.tracked; render() }
  }
  async function pickModel(files) {
    $('modelUpload').disabled = true
    try {
      const r = await load(files)
      $('modelHint').textContent = r.missing.length ? 'Не хватает текстур: ' + r.missing.join(', ') + '. Их можно добавить той же кнопкой' : '.dae вместе с текстурами, можно перетащить'
      toast('Модель загружена: ' + r.name + (r.missing.length ? '. Не хватает текстур: ' + r.missing.join(', ') : ''))
    } catch (e) { toast(e.message) } finally { $('modelUpload').disabled = false }
  }
  $('modelUpload').onclick = () => $('modelFile').click()
  $('modelFile').onchange = e => { const files = [...e.target.files]; e.target.value = ''; if (files.length) pickModel(files) }
  const dropPhoto = window.ondrop
  window.ondrop = e => {
    const files = [...e.dataTransfer.files]
    if (!files.some(f => /\.dae$/i.test(f.name)) && !e.target.closest?.('#config')) return dropPhoto.call(window, e)
    e.preventDefault(); $('drop').classList.remove('drag'); pickModel(files)
  }

  const file = ({ data, name, mime }) => new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name, { type: mime })
  return {
    available: () => !!slots[CUSTOM],
    /** File name of the model shown for this state.sex; none for the ones drawn into the app. */
    nameOf: sex => slots[sex]?.source.name,
    /** For the MCP server: which of the files beside the .dae are its textures. */
    match: (text, name, files) => match(open(text), name, files, true),
    install: (text, name, images, slot) => install({ name, dae: open(text) }, Object.fromEntries(Object.entries(images).map(([r, i]) => [r, file(i)])), slot === 'male' ? MALE : CUSTOM),
  }
})()
