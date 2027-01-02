// Tools that make pictures and files.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { z } from 'zod'
import { SEX } from '../controls.ts'
import { writeBlend } from '../blender.ts'
import { checkPackage } from '../package.ts'
import { buildPosePlayer, buildSims4 } from '../sims4.ts'
import type { Page } from 'playwright'
import { getControls, write, viewSchema, toView, checkRegion, type Status, type Studio, MALE_DAE } from './shared.ts'

const focusSchema = z.object({
  region: z.string().describe('id части тела из list_controls, например palm, head, foot'),
  side: z.enum(['L', 'R', 'both']).default('L').describe('Для парных частей'),
})

const NAME_RE = /^[A-Za-z0-9_]+$/

async function currentRig(page: Page, studio: Studio, rig?: string) {
  if (rig) {
    const file = studio.path(rig)
    if (!await stat(file).catch(() => null)) throw new Error(`Нет рига: ${file}`)
    const ext = extname(file).toLowerCase()
    if (ext !== '.dae' && ext !== '.blend') throw new Error('rig: нужен .dae или .blend')
    return file
  }
  const sex = SEX[Number((await getControls(page)).find(c => c.id === 'sex')!.value)]
  if (sex === 'custom') {
    if (!studio.sources.customDae) throw new Error('Своя модель загружена без пути. Передайте rig к .dae или .blend')
    return studio.customFile()
  }
  if (sex === 'male') return MALE_DAE
  throw new Error('Для встроенной женской модели укажите rig или сначала загрузите .dae через load_model')
}

const PLAYER_NAME = /^[A-Za-z0-9_:]+$/

async function posePlayerIcon(page: Page, icon?: string) {
  if (icon) {
    const file = icon
    if (extname(file).toLowerCase() !== '.png') throw new Error('Иконка должна быть PNG 64×64')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
    const data = await readFile(file)
    if (data.length < 24 || data.subarray(1, 4).toString('ascii') !== 'PNG') throw new Error('Иконка должна быть PNG 64×64')
    if (data.readUInt32BE(16) !== 64 || data.readUInt32BE(20) !== 64) throw new Error(`Иконка ${data.readUInt32BE(16)}×${data.readUInt32BE(20)}, нужна 64×64`)
    return data
  }
  await checkRegion(page, 'head')
  const shot = await page.evaluate(a => window.__poseform.capture(a), {
    views: [toView('front')], columns: 1, labels: false, background: '#24262b', mime: 'image/png',
    width: 64, height: 64, zoom: 1, grid: false, cas: true, focus: { region: 'head', side: 'both' },
  }) as { data: string }
  return Buffer.from(shot.data, 'base64')
}

export function registerExport(server: McpServer, studio: Studio) {
  const { app, sources, text } = studio
  server.registerTool('render', {
    title: 'Рендер с ракурсов',
    description: 'Картинка текущей позы с одного или нескольких ракурсов (коллаж). Вид в окне пользователя не меняется. focus даёт крупный план части тела. cas: true снимает вид как в CAS, текущая поза не меняется.',
    inputSchema: {
      views: z.array(viewSchema).min(1).max(8).default(['front', 'three_quarter_left', 'model_left', 'back']),
      focus: focusSchema.optional(),
      zoom: z.number().min(0.35).max(4).default(1).describe('Множитель масштаба'),
      width: z.number().int().min(128).max(1536).optional().describe('Ширина одного кадра'),
      height: z.number().int().min(128).max(1536).optional().describe('Высота одного кадра'),
      skeleton: z.boolean().optional().describe('Показать кости только на этом рендере'),
      textures: z.boolean().optional().describe('false — серая модель, форма читается лучше'),
      grid: z.boolean().default(true),
      cas: z.boolean().default(false).describe('true — кадр как в CAS: поза отражается только на время снимка'),
      save_path: z.string().optional().describe('Также сохранить картинку в .jpg'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ views, focus, save_path, overwrite, width, height, cas, ...o }) => app.run(async page => {
    if (focus) await checkRegion(page, focus.region)
    const file = save_path && await studio.target(save_path, '.jpg', overwrite)
    const single = views.length === 1
    const shot: { data: string; width: number; height: number } = await page.evaluate(a => window.__poseform.capture(a), {
      ...o, focus, cas, views: views.map(toView), columns: 4, labels: true, background: '#24262b', mime: 'image/jpeg',
      width: width ?? (single ? 768 : 400), height: height ?? (single ? 1024 : 600),
    })
    if (file) await write(file, Buffer.from(shot.data, 'base64'))
    const result = text(`${shot.width}×${shot.height}: ${views.map(v => toView(v).label).join(', ')}${cas ? ' (CAS)' : ''}${file ? `\nСохранено: ${file}` : ''}`)
    result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
    return result
  }))

  server.registerTool('export', {
    title: 'Экспорт',
    description: 'Сохраняет файл: glb — 3D-модель со скелетом, png — вид модели, json — поза и кости. Несколько ракурсов за раз: views и метки в пути, например "out/render_{yaw}.png".',
    inputSchema: {
      format: z.enum(['glb', 'png', 'json']), path: z.string(), overwrite: z.boolean().default(false),
      view: viewSchema.default('front').describe('Только для png'),
      views: z.array(viewSchema).min(1).max(36).optional().describe('Только для png, вместо view. В path нужна метка {yaw}, {pitch}, {view} (имя ракурса) или {n} (номер)'),
      background: z.string().regex(/^(transparent|#[0-9a-fA-F]{6})$/).default('transparent').describe('Только для png: transparent или цвет вида #808080'),
      width: z.number().int().min(128).max(4096).default(1536).describe('Только для png'),
      height: z.number().int().min(128).max(4096).default(2048).describe('Только для png'),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ format, path, overwrite, view, views, background, width, height }) => app.run(async page => {
    if (format === 'png') {
      const shots = (views ?? [view]).map((v, i) => {
        const { yaw, pitch } = toView(v), marks: Record<string, string | number> = { yaw, pitch, n: i + 1, view: typeof v === 'string' ? v : `yaw${yaw}_pitch${pitch}` }
        return { view: toView(v), path: path.replace(/\{(yaw|pitch|view|n)\}/g, (_, k) => String(marks[k])) }
      })
      if (new Set(shots.map(s => s.path)).size < shots.length) throw new Error('Несколько ракурсов попадают в один файл: добавьте в path метку {n}, {view} или {yaw}')
      const targets = await Promise.all(shots.map(s => studio.target(s.path, '.png', overwrite))) // all before the first write
      const saved: string[] = []
      for (const [i, s] of shots.entries()) {
        const { data } = await page.evaluate(a => window.__poseform.capture(a), { views: [s.view], columns: 1, width, height, zoom: 1, grid: false, labels: false,
          background: background === 'transparent' ? null : background, floor: false, mime: 'image/png' }) as { data: string }
        const bytes = Buffer.from(data, 'base64')
        await write(targets[i], bytes)
        saved.push(`${targets[i]} (${Math.round(bytes.length / 1024)} КБ)`)
      }
      return text(saved.length > 1 ? `Сохранено файлов: ${saved.length}\n${saved.join('\n')}` : `Сохранено: ${saved[0]}`)
    }
    if (views) throw new Error('views подходит только для png')
    const file = await studio.target(path, `.${format}`, overwrite)
    let data: string | Buffer
    if (format === 'json') data = await page.evaluate(() => window.__poseform.exportJson()) as string
    else data = Buffer.from(await page.evaluate(() => window.__poseform.exportGlb()), 'base64')
    await write(file, data)
    return text(`Сохранено: ${file} (${Math.round(Buffer.byteLength(data) / 1024)} КБ)`)
  }))

  server.registerTool('export_sims4', {
    title: 'Экспорт в Sims 4',
    description: 'Собирает из текущей позы файл для Sims 4. Путь на .package — готовый мод: в редакторе персонажа (CAS) поза заменяет анимацию черты, встроен шаблон «Романтик» для мужчин. Путь на .clip — отдельный клип с заголовком .clipheader рядом; имя файла становится именем клипа. После сборки суставы в готовом файле сверяются с позой. Нужен Python 3.8+. Файлы кладутся только по указанному пути: в папку Mods игры сами не попадают.',
    inputSchema: {
      path: z.string().describe('.package или .clip'),
      template: z.string().optional().describe('Свой клип-шаблон версии 14 с одним кадром на канал: другая черта или пол. Пакет заменит именно его анимацию'),
      sex: z.enum(['m', 'f']).default('m').describe('Пол для встроенного шаблона .package; сейчас есть только m'),
      mirror: z.boolean().optional().describe('Отразить позу. CAS показывает клип зеркально, поэтому для .package по умолчанию true, для .clip — false'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ path, template, sex, mirror, overwrite }) => app.run(async page => {
    const ext = extname(path).toLowerCase(), kind = ext === '.package' ? 'package' : ext === '.clip' ? 'clip' : null
    if (!kind) throw new Error('Имя файла должно заканчиваться на .package или .clip')
    const name = basename(path, extname(path)), base = join(dirname(path), name)
    if (kind === 'clip' && !/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`Имя файла станет именем клипа, в нём допустимы только латиница, цифры и _: ${name}`)
    const targets: Record<string, string> = {}
    for (const e of kind === 'package' ? ['.package'] : ['.clip', '.clipheader']) targets[e] = await studio.target(e === ext ? path : base + e, e, overwrite)
    const source = template && studio.path(template)
    if (source && !await stat(source).catch(() => null)) throw new Error(`Нет шаблона: ${source}`)
    const reflected = mirror ?? kind === 'package', pose = await page.evaluate(() => window.__poseform.exportJson()) as string
    const { files, report } = await buildSims4(pose, { kind, name, template: source || undefined, sex, mirror: reflected })
    for (const [e, file] of Object.entries(targets)) await write(file, files[e])
    if (kind === 'package') {
      const checked = await checkPackage(targets['.package'], 'cas')
      if (!checked.ok) throw new Error(checked.errors.join('\n'))
    }
    return text([`Сохранено: ${Object.values(targets).join(', ')}`,
      kind === 'package' ? `Заменяет в игре клип ${report.clip}. Положите файл в папку Mods; рядом не должно быть другого мода с тем же клипом.` : `Имя клипа: ${report.clip}.`,
      `Каналов ${report.channels}, длительность ${report.seconds.toFixed(0)} с, отражение: ${reflected ? 'да' : 'нет'}.`,
      `Проверка: суставы в готовом файле расходятся с позой не больше чем на ${report.worst_cm.toFixed(2)} см (${report.worst}).${report.worst_cm > 1 ? ' Это много: возможно, у модели другие пропорции, чем у взрослого Сима.' : ''}`].join('\n'))
  }))

  server.registerTool('export_pose_player', {
    title: 'Набор Pose Player',
    description: 'Собирает из текущей позы .package для Pose Player: клип без зеркала CAS, новое имя, snippet, STBL и иконка PNG 64×64. CAS-пакет этим инструментом не пишется: его собирает export_sims4. Имя клипа черты в набор класть нельзя. Без icon студия снимает портрет как в CAS. sample задаёт длительность клипа. После сборки пакет проверяется, суставы сверяются с позой. Нужен Python 3.8+. В папку Mods файл сам не попадает.',
    inputSchema: {
      path: z.string().describe('.package набора Pose Player'),
      pack_name: z.string().describe('Имя набора, например автор:PosePack_имя'),
      pose_name: z.string().describe('Имя клипа позы, например автор:имя_позы'),
      display: z.string().describe('Название набора в списке'),
      description: z.string().describe('Описание набора'),
      pose_display: z.string().describe('Название позы'),
      pose_description: z.string().describe('Описание позы'),
      author: z.string().describe('Автор'),
      icon: z.string().optional().describe('PNG 64×64; иначе портрет текущей позы как в CAS'),
      sample: z.string().optional().describe('Образец Pose Player: из него берётся длительность клипа'),
      template: z.string().optional().describe('Свой клип-шаблон версии 14, как у export_sims4'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ path, pack_name, pose_name, display, description, pose_display, pose_description, author, icon, sample, template, overwrite }) => app.run(async page => {
    const file = await studio.target(path, '.package', overwrite)
    if (!PLAYER_NAME.test(pack_name) || !PLAYER_NAME.test(pose_name)) throw new Error('Имя набора и клипа: латиница, цифры, _ и :')
    if (/^a_cas_/i.test(pose_name)) throw new Error('Имя клипа набора не должно быть клипом черты CAS')
    const source = template && studio.path(template)
    if (source && !await stat(source).catch(() => null)) throw new Error(`Нет шаблона: ${source}`)
    const samplePath = sample && studio.path(sample)
    if (samplePath && !await stat(samplePath).catch(() => null)) throw new Error(`Нет образца: ${samplePath}`)
    const pose = await page.evaluate(() => window.__poseform.exportJson()) as string
    const built = await buildPosePlayer(pose, await posePlayerIcon(page, icon && studio.path(icon)), {
      pack: pack_name, pose: pose_name, display, description, poseDisplay: pose_display, poseDescription: pose_description,
      author, template: source || undefined, sample: samplePath || undefined,
    })
    await write(file, built.file)
    const checked = await checkPackage(file, 'pose_player')
    if (!checked.ok) throw new Error(checked.errors.join('\n'))
    return text([`Сохранено: ${file}`,
      `Набор ${built.player.pack}, клип ${built.player.pose}, instance ${built.player.instance}.`,
      `Длительность ${built.player.duration.toFixed(4)} с, строк ${built.player.strings}, локалей ${built.player.locales}.`,
      `Проверка: суставы расходятся не больше чем на ${built.report.worst_cm.toFixed(2)} см (${built.report.worst}).${built.report.worst_cm > 1 ? ' Это много: возможно, у модели другие пропорции, чем у взрослого Сима.' : ''}`,
      'Нужен Pose Player Эндрю. Положите файл в Mods. Книга CAS в режиме жизни сама не появится.'].join('\n'))
  }))

  server.registerTool('export_blend', {
    title: 'Экспорт в Blender',
    description: 'Пишет текущую позу в .blend на риге Sims 4. Без rig берёт DAE текущей модели: для мужской — Mortimer Goth, для своей — файл load_model. На встроенной женской модели нужен явный rig или сначала load_model. Для .dae нужен Blender 4.x (blender_45 или BLENDER_DAE); готовый .blend открывается и в Blender 5. Нужны Python 3.8+ и этот Blender.',
    inputSchema: {
      path: z.string().describe('Куда записать .blend'),
      rig: z.string().optional().describe('.dae или .blend с ригом Sims 4; иначе DAE текущей модели'),
      name: z.string().optional().describe('Имя Action; иначе имя файла'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ path, rig, name, overwrite }) => app.run(async page => {
    const file = await studio.target(path, '.blend', overwrite)
    const action = name ?? basename(file, extname(file))
    if (!NAME_RE.test(action)) throw new Error(`Имя Action станет именем клипа, в нём допустимы только латиница, цифры и _: ${action}`)
    const source = await currentRig(page, studio, rig)
    const pose = await page.evaluate(() => window.__poseform.exportJson()) as string
    const report = await writeBlend(pose, { rig: source, out: file, name: action })
    sources.lastBlend = file
    return text([`Сохранено: ${file}`, `Риг: ${source}`, `Action: ${report.action}`, `Костей ${report.bones}`,
      `Ошибка суставов до ${report.worst_cm.toFixed(2)} см${report.worst_cm > 1 ? ': это много, проверьте, что риг взрослый Sims 4' : ''}`].join('\n'))
  }))

  server.registerTool('export_mod', {
    title: 'Комплект для мода',
    description: 'Пишет в папку комплект для агента мода: pose.json, pose.clip и pose.clipheader, preview_front.jpg, preview_cas.jpg, pose.blend если есть риг и Blender для DAE, manifest.json. Это не готовый пакет в Mods: .package собирает export_sims4. name клипа по умолчанию pose. template как у export_sims4. Нужен Python 3.8+.',
    inputSchema: {
      path: z.string().describe('Папка комплекта'),
      name: z.string().default('pose').describe('Имя клипа: латиница, цифры и _'),
      template: z.string().optional().describe('Свой клип-шаблон версии 14, как у export_sims4'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, ({ path, name, template, overwrite }) => app.run(async page => {
    if (!NAME_RE.test(name)) throw new Error(`Имя клипа: только латиница, цифры и _: ${name}`)
    const folder = studio.path(path, true)
    const existing = await stat(folder).catch(() => null)
    if (existing && !existing.isDirectory()) throw new Error(`Нужна папка, а не файл: ${folder}`)
    const source = template && studio.path(template)
    if (source && !await stat(source).catch(() => null)) throw new Error(`Нет шаблона: ${source}`)
    const files = {
      pose: join(folder, 'pose.json'),
      clip: join(folder, `${name}.clip`),
      header: join(folder, `${name}.clipheader`),
      front: join(folder, 'preview_front.jpg'),
      cas: join(folder, 'preview_cas.jpg'),
      blend: join(folder, 'pose.blend'),
      manifest: join(folder, 'manifest.json'),
    }
    if (!overwrite) {
      for (const file of Object.values(files)) if (await stat(file).catch(() => null)) throw new Error(`Файл уже есть: ${file}. Для замены передайте overwrite: true`)
    }
    await mkdir(folder, { recursive: true })
    const pose = await page.evaluate(() => window.__poseform.exportJson()) as string
    await write(files.pose, pose)
    const built = await buildSims4(pose, { kind: 'clip', name, template: source || undefined, sex: 'm', mirror: false })
    await write(files.clip, built.files['.clip'])
    await write(files.header, built.files['.clipheader'])
    const front = await page.evaluate(a => window.__poseform.capture(a), {
      views: [toView('front')], columns: 1, labels: false, background: '#24262b', mime: 'image/jpeg',
      width: 768, height: 1024, zoom: 1, grid: false, cas: false,
    }) as { data: string }
    const cas = await page.evaluate(a => window.__poseform.capture(a), {
      views: [toView('front')], columns: 1, labels: false, background: '#24262b', mime: 'image/jpeg',
      width: 768, height: 1024, zoom: 1, grid: false, cas: true,
    }) as { data: string }
    await write(files.front, Buffer.from(front.data, 'base64'))
    await write(files.cas, Buffer.from(cas.data, 'base64'))
    const sex = SEX[Number((await getControls(page)).find(c => c.id === 'sex')!.value)]
    const model = (await page.evaluate(() => window.__poseform.status()) as Status)
    let blend: { path: string; rig: string; bones: number; worst_cm: number } | { skipped: string } | undefined
    try {
      const rig = await currentRig(page, studio)
      const report = await writeBlend(pose, { rig, out: files.blend, name })
      sources.lastBlend = files.blend
      blend = { path: files.blend, rig, bones: report.bones, worst_cm: report.worst_cm }
    } catch (e) {
      blend = { skipped: (e as Error).message }
    }
    const manifest = {
      model: { sex, name: model.model ?? null, dae: studio.currentDae(sex) || null },
      photos: sources.photoFiles,
      pose: files.pose,
      clip: files.clip,
      clipheader: files.header,
      clip_name: built.report.clip,
      mirror: false,
      preview_front: files.front,
      preview_cas: files.cas,
      blend: 'path' in (blend ?? {}) ? files.blend : null,
      blend_report: blend,
      joint_error_cm: built.report.worst_cm,
      worst: built.report.worst,
    }
    await write(files.manifest, JSON.stringify(manifest, null, 2))
    const blendLine = blend && 'path' in blend
      ? `Blend: ${files.blend}, костей ${blend.bones}, ошибка суставов до ${blend.worst_cm.toFixed(2)} см`
      : `Blend не записан: ${blend && 'skipped' in blend ? blend.skipped : 'нет рига'}`
    return text([`Комплект: ${folder}`, `Поза: ${files.pose}`, `Клип: ${files.clip}, ${files.header}`,
      `Превью: ${files.front}, ${files.cas}`, blendLine, `Манифест: ${files.manifest}`,
      `Проверка клипа: суставы расходятся не больше чем на ${built.report.worst_cm.toFixed(2)} см (${built.report.worst}).`,
      'Готовый .package собирает export_sims4. В папку Mods файлы сами не попадают.'].join('\n'))
  }))
}
