// Tools that bring in models and saved poses, and look into packages.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { z } from 'zod'
import { changed, resolve, SEX, show, type Value } from '../controls.ts'
import { readBlend } from '../blender.ts'
import { flipPoseFile } from '../flip.ts'
import { checkPackage, describeInspect, inspectPackage, readPackage } from '../package.ts'
import { keepExcept, mergeParts, PARTS, type Part, type PoseFile } from '../parts.ts'
import { fileSchema } from '../pose-file.ts'
import type { Page } from 'playwright'
import { getControls, json, toView, baked, type Studio } from './shared.ts'

const PREVIEW_VIEWS = (['front', 'three_quarter_left', 'model_left', 'back'] as const).map(toView)

async function collage(page: Page, cas = false) {
  return page.evaluate(a => window.__poseform.capture(a), {
    views: PREVIEW_VIEWS, columns: 4, labels: true, background: '#24262b', mime: 'image/jpeg',
    width: 400, height: 600, zoom: 1, grid: true, cas,
  }) as Promise<{ data: string; width: number; height: number }>
}

function withShot(text: Studio['text'], message: string, shot: { data: string; width: number; height: number }) {
  const result = text(`${message}\n${shot.width}×${shot.height}: ${PREVIEW_VIEWS.map(v => v.label).join(', ')}`)
  result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
  return result
}

const keepSchema = z.array(z.enum(PARTS)).min(1).optional()
  .describe('Части текущей позы, которые не брать из файла: body, hands, head, face')

async function applyPoseFile(page: Page, path: string, data: z.infer<typeof fileSchema>, keepSex = false, keep?: Part[]) {
  const current = keep?.length ? await baked(page) : undefined
  const controls = await getControls(page)
  const values: Record<string, Value> = { ...data.state }
  if (keepSex) values.sex = show(controls.find(c => c.id === 'sex')!)
  else if ('sex' in values) values.sex = SEX[Number(values.sex)] ?? 'неизвестно'
  // The pose does not contain the model itself.
  const absent = values.sex === 'custom' && !controls.find(c => c.id === 'sex')!.options!.includes('custom')
  if (absent) values.sex = 'female'
  // A pose made on a built-in model is meant for whatever model is on screen: do not take the user's own one away.
  const own = controls.find(c => c.id === 'sex')!.value === SEX.indexOf('custom')
  if (own) values.sex = 'custom'
  const defaults: Record<string, number | boolean> = await page.evaluate(() => window.__poseform.defaults())
  if (data.pose) data.pose.source = { ...data.pose.source, file: basename(path) }
  const next = { ...defaults, ...resolve(controls, values) }, saved = Number(data.state.sex)
  const differs: number = await page.evaluate(([s, p, b, sex]) => window.__poseform.load(s, p, b, sex),
    [next, data.pose, data.bones, !keepSex && (saved === 0 || saved === 1) ? saved : next.sex] as const)
  let kept = ''
  if (current && keep?.length) {
    const merged = mergeParts(await baked(page), current, keep)
    await applyPoseFile(page, path, fileSchema.parse(merged), true)
    await page.evaluate(() => window.__poseform.forgetPrevious())
    kept = `\nОставлены части текущей позы: ${keep.join(', ')}. Остальное взято из файла. Регуляторы начинаются с нуля: правки уже в костях.`
  }
  return `Загружено. Изменено относительно умолчаний: ${json(changed(await getControls(page)))}${absent ? '\nПоза сохранена со своей моделью, она сейчас не загружена: показана встроенная. Загрузите модель через load_model, поза останется.' : ''}${differs && !keep?.length ? `\nПоза взята из готовых поворотов костей: по точкам фото здесь получилось бы иначе (до ${differs}°). Правки из файла уже в неё входят, регуляторы начинаются с нуля.` : ''}${kept}`
}

async function readPosePath(path: string) {
  const file = path, ext = extname(file).toLowerCase()
  if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
  if (ext === '.json') {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(file, 'utf8')))
    if (!parsed.success) throw new Error('Это не файл позы Poseform: ' + z.prettifyError(parsed.error))
    return { file, data: parsed.data, keepSex: false, note: '' }
  }
  if (ext === '.blend') {
    const { pose, report } = await readBlend(file)
    const parsed = fileSchema.safeParse(pose)
    if (!parsed.success) throw new Error('Blender вернул позу, которую студия не приняла: ' + z.prettifyError(parsed.error))
    const restored = report?.pose_flipped ? fileSchema.parse(flipPoseFile(parsed.data as PoseFile)) : parsed.data
    const note = report ? `\nИз Blender: арматура ${report.armature}, ${report.action ? `Action ${report.action}` : 'текущая поза'}, кадр ${report.frame}, костей ${report.bones}.${report.pose_flipped ? ' В файле pose_flipped: поза была показана как в CAS и отражена обратно.' : ''}` : ''
    return { file, data: restored, keepSex: true, note }
  }
  if (ext === '.package') {
    const { pose, report } = await readPackage(file)
    const parsed = fileSchema.safeParse(pose)
    if (!parsed.success) throw new Error('Пакет вернул позу, которую студия не приняла: ' + z.prettifyError(parsed.error))
    const note = report ? `\nИз пакета: клип ${report.clip}, каналов ${report.channels}, костей ${report.bones}.` : ''
    return { file, data: parsed.data, keepSex: true, note }
  }
  throw new Error('Нужен файл .json, .blend или .package')
}

export function registerImport(server: McpServer, studio: Studio) {
  const { app, sources, text } = studio
  server.registerTool('load_state', {
    title: 'Загрузить позу',
    description: 'Загружает .json, сохранённый через get_state, export или кнопку экспорта в приложении. Заменяет текущую позу; отменяется через history. Своя модель из load_model остаётся на экране. keep оставляет части текущей позы: body, hands, head, face.',
    inputSchema: { path: z.string(), keep: keepSchema },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ path, keep }) => app.run(async page => {
    const parsed = fileSchema.safeParse(JSON.parse(await readFile(studio.path(path), 'utf8')))
    if (!parsed.success) throw new Error('Это не файл позы Poseform: ' + z.prettifyError(parsed.error))
    return text(await applyPoseFile(page, path, parsed.data, false, keep))
  }))

  server.registerTool('load_blend', {
    title: 'Поза из Blender',
    description: 'Читает позу рига Sims 4 из .blend и ставит её на модель, затем возвращает коллаж front, three_quarter_left, model_left, back. Берутся повороты костей b__Имя__ и сдвиги бровей и рта: текущий кадр, либо action и frame. Если в сцене pose_flipped, поза показана как в CAS и отражается обратно. Модель на экране не меняется. Регуляторы после загрузки с нуля: правки уже в костях. Нужен Blender 2.93+ (путь в BLENDER, если его нет в PATH). keep оставляет части текущей позы: например head и face, чтобы взять из файла только тело. Сверку с фото делайте отдельно через compare_reference.',
    inputSchema: {
      path: z.string().describe('Файл .blend с арматурой рига Sims 4'),
      action: z.string().optional().describe('Имя Action; иначе текущий Action арматуры или единственный в файле'),
      frame: z.number().int().optional().describe('Кадр; иначе кадр, сохранённый в файле'),
      armature: z.string().optional().describe('Имя объекта арматуры, если их несколько'),
      mirror: z.boolean().optional().describe('Отразить позу. Если в файле pose_flipped, по умолчанию true: поза возвращается к исходным сторонам. false — взять как в файле'),
      keep: keepSchema,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, async ({ path, action, frame, armature, mirror, keep }) => {
    const file = studio.path(path)
    if (extname(file).toLowerCase() !== '.blend') throw new Error('Нужен файл .blend')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
    const { pose, report } = await readBlend(file, { action, frame, armature })
    const parsed = fileSchema.safeParse(pose)
    if (!parsed.success) throw new Error('Blender вернул позу, которую студия не приняла: ' + z.prettifyError(parsed.error))
    const restore = mirror ?? !!report?.pose_flipped
    const data = restore ? fileSchema.parse(flipPoseFile(parsed.data as PoseFile)) : parsed.data
    return app.run(async page => {
      const loaded = await applyPoseFile(page, file, data, true, keep)
      sources.lastBlend = file
      const from = report ? [`арматура ${report.armature}`, report.action ? `Action ${report.action}` : 'текущая поза', `кадр ${report.frame}`, `костей ${report.bones}`, restore ? 'отражение: да' : 'отражение: нет'].join(', ') : ''
      const flipped = report?.pose_flipped ? '\nВ файле pose_flipped: в Blender поза показана как в CAS.' : ''
      const warn = report && report.axes_fit_error_cm > 2 ? `\nРиг заметно отличается от взрослого Sims 4 (${report.axes_fit_error_cm} см).` : ''
      const more = report && report.actions.length > 1 ? `\nВ файле Action: ${report.actions.join(', ')}.` : ''
      return withShot(text, `${loaded}${from ? `\nИз Blender: ${from}.` : ''}${flipped}${warn}${more}`, await collage(page))
    })
  })

  server.registerTool('inspect_package', {
    title: 'Состав пакета Sims 4',
    description: 'Показывает, что лежит в .package: CAS-замена клипа черты, набор Pose Player или смесь. Печатает ресурсы, имена клипов, FNV-64, число кадров на канал, snippet, STBL и иконку. Студию не открывает. Нужен Python 3.8+.',
    inputSchema: { path: z.string().describe('Файл .package') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path }) => {
    const file = studio.path(path)
    if (extname(file).toLowerCase() !== '.package') throw new Error('Нужен файл .package')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
    return text(describeInspect(await inspectPackage(file)))
  })

  server.registerTool('check_package', {
    title: 'Проверка пакета Sims 4',
    description: 'Проверяет .package без запуска игры. CAS: ровно CLIP и CLIP_HEADER, имя, FNV-64, версия 14, один кадр на канал. Pose Player: STBL v5, snippet PosePackInstance, имя клипа, PNG 64×64, запрет клипа черты a_CAS_*. Без kind тип берётся из файла. Студию не открывает. Нужен Python 3.8+.',
    inputSchema: {
      path: z.string().describe('Файл .package'),
      kind: z.enum(['cas', 'pose_player']).optional().describe('cas или pose_player; иначе тип определяется по содержимому'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path, kind }) => {
    const file = studio.path(path)
    if (extname(file).toLowerCase() !== '.package') throw new Error('Нужен файл .package')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
    const report = await checkPackage(file, kind)
    if (!report.ok) throw new Error(report.errors.join('\n'))
    return text([`OK ${report.kind}`, describeInspect(report.inspect)].join('\n'))
  })

  server.registerTool('load_package', {
    title: 'Поза из Sims 4',
    description: 'Читает позу рига Sims 4 из .package и ставит её на модель. Однокадровый клип берётся как есть. Если на канале несколько кадров, нужен tick: остаётся последний ключ с тиком не больше заданного. Тик 0 в исходной анимации черты — A-поза. CAS показывает клип зеркально, поэтому по умолчанию поза отражается обратно, как у пакетов из export_sims4. Для набора Pose Player передайте mirror: false. Модель на экране не меняется. Регуляторы после загрузки с нуля. Форма лица CAS_* в клипе остаётся в покое. Нужен Python 3.8+. keep оставляет части текущей позы: body, hands, head, face.',
    inputSchema: {
      path: z.string().describe('Файл .package с клипом позы'),
      clip: z.string().optional().describe('Имя клипа, если в пакете их несколько'),
      tick: z.number().int().min(0).optional().describe('Тик удерживаемой позы, если в клипе несколько кадров. Тик 0 — A-поза'),
      mirror: z.boolean().default(true).describe('Отразить позу обратно. Для пакетов CAS по умолчанию true; для клипа Pose Player и клипа без отражения — false'),
      keep: keepSchema,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, async ({ path, clip, tick, mirror, keep }) => {
    const file = studio.path(path)
    if (extname(file).toLowerCase() !== '.package') throw new Error('Нужен файл .package')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
    const { pose, report } = await readPackage(file, { clip, mirror, tick })
    const parsed = fileSchema.safeParse(pose)
    if (!parsed.success) throw new Error('Пакет вернул позу, которую студия не приняла: ' + z.prettifyError(parsed.error))
    return app.run(async page => {
      const loaded = await applyPoseFile(page, file, parsed.data, true, keep)
      const from = report ? [`клип ${report.clip}`, `каналов ${report.channels}`, `костей ${report.bones}`, `отражение: ${report.mirror ? 'да' : 'нет'}`, report.tick != null ? `тик ${report.tick}` : ''].filter(Boolean).join(', ') : ''
      return text(`${loaded}${from ? `\nИз пакета: ${from}.` : ''}`)
    })
  })

  server.registerTool('apply_parts', {
    title: 'Взять части позы из файла',
    description: 'Берёт из файла только указанные части, остальное оставляет как сейчас. parts: body — корпус, руки и ноги без кистей; hands — кисти и пальцы; head — поворот головы; face — мимика. Файл .json, .blend или .package. Для .blend при нескольких Action сначала загрузите его через load_blend. Если источник .blend, в ответе тот же коллаж, что у load_blend. После вызова проверьте check_intersections: кисть следует за новым предплечьем и может зайти в тело.',
    inputSchema: {
      path: z.string().describe('.json, .blend или .package'),
      parts: z.array(z.enum(PARTS)).min(1).describe('Какие части взять из файла'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ path, parts }) => app.run(async page => {
    const { file, data, keepSex, note } = await readPosePath(studio.path(path))
    const loaded = await applyPoseFile(page, file, data, keepSex, keepExcept(parts)) + note
    if (extname(file).toLowerCase() === '.blend') {
      sources.lastBlend = file
      return withShot(text, loaded, await collage(page))
    }
    return text(loaded)
  }))

  server.registerTool('load_model', {
    title: 'Загрузить свою модель',
    description: 'Загружает модель COLLADA (.dae) с ригом Sims 4 и текстурами; текущая поза сохраняется. Текстуры рядом с файлом находятся сами: по именам внутри .dae или по имени модели со словом diffuse, normal, specular. Если они лежат в другом месте, передайте textures. Вернуть встроенную: set_controls {"sex": "female"}, снова свою: "custom".',
    inputSchema: {
      path: z.string().describe('Файл .dae или папка, где он один'),
      textures: z.object({ diffuse: z.string().optional(), normal: z.string().optional(), specular: z.string().optional() }).strict().default({})
        .describe('Пути к PNG, JPG или WebP, если автопоиск не подходит: diffuse — цвет, normal — нормали, specular — блики'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ path, textures }) => app.run(async page => {
    const r = await studio.loadModel(page, studio.path(path), Object.fromEntries(Object.entries(textures).filter(([, p]) => p).map(([role, p]) => [role, studio.path(p!)])))
    return text([
      `Загружено: ${r.name}, рост ${r.height.toFixed(2)} м, вершин ${r.vertices}. Поза сохранена.`,
      `Части: ${r.meshes.map((m: { name: string }) => m.name).join(', ')}`,
      `Текстуры: ${Object.entries(r.textures).filter(([, n]) => n).map(([role, n]) => `${role} — ${n}`).join(', ') || 'нет'}`,
      ...(r.missing.length ? [`Не найдены текстуры: ${r.missing.join(', ')}. Положите их рядом с .dae или передайте в textures.`] : []),
      ...r.warnings.map((w: string) => `Внимание: ${w}`),
      ...(r.problem ? [`Внимание: ${r.problem}`] : []),
    ].join('\n'))
  }))
}
