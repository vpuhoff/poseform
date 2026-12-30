#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve as absolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { PoseformApp } from './app.ts'
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, listenHttp } from './http.ts'
import { changed, describe, GROUPS, groupOf, resolve, SEX, show, type Control, type Value } from './controls.ts'
import { flipBlend, readBlend, writeBlend } from './blender.ts'
import { flipPoseFile } from './flip.ts'
import { installModel, MIME } from './model-files.ts'
import { checkPackage, describeInspect, inspectPackage, readPackage } from './package.ts'
import { keepExcept, mergeParts, PARTS, type Part, type PoseFile } from './parts.ts'
import { buildPosePlayer, buildSims4 } from './sims4.ts'
import { describeClashes, describeContact, describeEffects, describeEvaluation, describeFaceRefined, describeMatch, describePose, describePoseCheck, describeRefined, describeResolved, ENDS, photoPoints, weakJoints, type Clash, type Effect, type Evaluation, type FaceRefined, type GroundContact, type PoseCheck, type RawPhoto, type Refined, type Resolved, type Skeleton, type ViewMatch } from './report.ts'
import type { Page } from 'playwright'

/** Names of the places in contact.js. */
const PLACES = ['lower_back', 'upper_back', 'hip', 'hip_front', 'hip_back', 'belly', 'chest', 'opposite_chest', 'thigh', 'neck_back', 'head_back', 'cheek', 'chin', 'forehead'] as const
const app = new PoseformApp(process.argv.includes('--headless') || process.env.POSEFORM_HEADLESS === '1')
const INSTRUCTIONS = `Управление Poseform — 3D-студией поз. Как правильно пользоваться сервером, читайте инструментом docs: без аргументов он отдаёт GUIDE.md. Порядок работы: docs → status → list_controls → set_controls → render → правки.
Куда сдвинется кисть или стопа от регулятора, показывает get_pose с effects; итоговые углы костей — get_pose. Касается ли стопа пола — check_contact, без рендера. Сломанные и перекрученные суставы и искажения лица ищет check_pose. Поставить ладонь на тело — place_hand, проверить, не ушла ли она внутрь, — check_intersections, вывести наружу, почти не меняя позу, — resolve_intersections.
После load_reference сверяйте позу с фото: compare_reference показывает, evaluate_reference считает ошибку, refine_to_reference уменьшает её для руки или ноги, refine_face_to_reference подгоняет улыбку, брови, веки и взгляд. Если поза в студии другая, похожий ракурс текущей модели ищет match_view. Свою .dae загружает load_model. Позу на риг Sims 4 в .blend пишет export_blend; обратно load_blend и сразу рендер. keep у загрузки и apply_parts берут из файла только тело, кисти, голову или лицо. Вид как в CAS — render с cas: true, поза студии не меняется. Голову в градусах ставит set_head. Позу слева направо отражает flip_pose; повторный вызов возвращает исходную. Комплект для мода — export_mod; готовый CAS .package — export_sims4; набор Pose Player — export_pose_player. Состав .package смотрит inspect_package, проверку — check_package. Для сборки .blend из .dae нужен Blender 4.x (blender_45 или BLENDER_DAE).
Регуляторы частей тела добавляются к базовой позе (при старте это поза из примера). Чтобы лепить позу с нуля, поставьте body, hands и face в 0.
L и R — стороны самой модели, не зрителя: на виде front левая рука модели справа на картинке.
Знак углов проще проверить рендером. Позу смотрите минимум с двух ракурсов: по одному глубина не видна.`

const getControls = (page: Page): Promise<Control[]> => page.evaluate(() => window.__poseform.controls())
const text = (value: string): CallToolResult => {
  const notice = app.takeNotice()
  return { content: [{ type: 'text', text: notice ? `${notice}\n${value}` : value }] }
}
const json = (value: unknown) => JSON.stringify(value)

async function apply(page: Page, state: Record<string, number | boolean>, pose?: unknown) {
  await page.evaluate(([s, p, hasPose]) => window.__poseform.apply(s, hasPose ? p : undefined), [state, pose ?? null, pose !== undefined] as const)
}

async function checkTarget(path: string, ext: string, overwrite: boolean) {
  const file = absolute(path)
  if (extname(file).toLowerCase() !== ext) throw new Error(`Имя файла должно заканчиваться на ${ext}`)
  if (!overwrite && await stat(file).catch(() => null)) throw new Error(`Файл уже есть: ${file}. Для замены передайте overwrite: true`)
  return file
}
async function write(file: string, data: string | Buffer) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, data)
}

const VIEWS = {
  front: [0, 1.5], back: [180, 1.5], model_left: [90, 1.5], model_right: [-90, 1.5],
  three_quarter_left: [41, 1.5], three_quarter_right: [-41, 1.5], top: [0, 85], low: [0, -12],
} as const
const viewName = z.enum(Object.keys(VIEWS) as [keyof typeof VIEWS, ...(keyof typeof VIEWS)[]])
const viewSchema = z.union([viewName, z.object({
  yaw: z.number().min(-360).max(360).describe('Градусы вокруг модели: 0 спереди, 90 с её левого бока, 180 сзади'),
  pitch: z.number().min(-85).max(85).default(1.5).describe('Градусы: плюс — камера сверху, минус — снизу'),
})])
const toView = (v: z.infer<typeof viewSchema>) => typeof v === 'string'
  ? { yaw: VIEWS[v][0], pitch: VIEWS[v][1], label: v }
  : { ...v, label: `yaw ${v.yaw} pitch ${v.pitch}` }

const focusSchema = z.object({
  region: z.string().describe('id части тела из list_controls, например palm, head, foot'),
  side: z.enum(['L', 'R', 'both']).default('L').describe('Для парных частей'),
})
async function checkRegion(page: Page, id: string) {
  const regions: { id: string }[] = await page.evaluate(() => window.__poseform.regions())
  if (!regions.some(r => r.id === id)) throw new Error(`Нет части тела "${id}". Есть: ${regions.map(r => r.id).join(', ')}`)
}

const DOCS = {
  guide: { file: 'GUIDE.md', uri: 'poseform://docs/guide', title: 'Гайд Poseform MCP', description: 'Как правильно работать с MCP: цикл позы, фото, Blender и мод' },
  agents: { file: 'AGENTS.md', uri: 'poseform://docs/agents', title: 'Правила агента', description: 'Краткие инструкции агенту: подключение, Chromium, порядок инструментов' },
  readme: { file: 'README.md', uri: 'poseform://docs/readme', title: 'Справка Poseform MCP', description: 'Установка, подключение клиентов, все инструменты и ограничения' },
  sims4: { file: 'SIMS4.md', uri: 'poseform://docs/sims4', title: 'Мод позы Sims 4', description: 'CAS, Pose Player, проверка пакета и ориентация клипа' },
} as const
type DocTopic = keyof typeof DOCS
const DOC_TOPICS = Object.keys(DOCS) as [DocTopic, ...DocTopic[]]
const docPath = (topic: DocTopic) => fileURLToPath(new URL(`../${DOCS[topic].file}`, import.meta.url))
const readDoc = (topic: DocTopic) => readFile(docPath(topic), 'utf8')

function createServer() {
const server = new McpServer({ name: 'poseform', version: '0.1.0' }, { instructions: INSTRUCTIONS })

for (const topic of DOC_TOPICS) {
  const doc = DOCS[topic]
  server.registerResource(topic, doc.uri, { title: doc.title, description: doc.description, mimeType: 'text/markdown' }, async uri => ({
    contents: [{ uri: uri.href, mimeType: 'text/markdown', text: await readDoc(topic) }],
  }))
}

server.registerTool('docs', {
  title: 'Документация Poseform',
  description: 'Читает, как правильно пользоваться MCP. Без аргументов отдаёт GUIDE.md. topic: guide — полный гайд, agents — правила агента, readme — установка и все инструменты, sims4 — CAS, Pose Player и проверка пакета. Студию не открывает. Вызывайте в начале работы и когда нужен порядок цикла или ограничения инструмента.',
  inputSchema: { topic: z.enum(DOC_TOPICS).default('guide').describe('guide — как работать, agents — правила агента, readme — полная справка, sims4 — мод позы Sims 4') },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async ({ topic }) => text(await readDoc(topic)))

server.registerTool('list_controls', {
  title: 'Список регуляторов',
  description: 'Регуляторы с диапазонами и текущими значениями. Без аргументов — все; group или region сужает список.',
  inputSchema: { group: z.enum(GROUPS).optional(), region: z.string().optional().describe('например arm, elbow, palm, Index, head') },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, ({ group, region }) => app.run(async page => {
  if (region) await checkRegion(page, region)
  const list = (await getControls(page)).filter(c => (!group || groupOf(c.group) === group) && (!region || c.region === region))
  return text(list.length ? describe(list) : 'Под эти условия регуляторов нет.')
}))

server.registerTool('set_controls', {
  title: 'Изменить регуляторы',
  description: 'Меняет сколько угодно регуляторов одним шагом истории. Ключи — id из list_controls; "arm_both_lift" задаёт обе стороны. При любой ошибке не меняется ничего. Значения округляются до целых.',
  inputSchema: {
    values: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).describe('Например {"arm_L_lift": 60, "head__y": -20, "sex": "male"}'),
    relative: z.boolean().default(false).describe('Прибавить числа к текущим значениям'),
  },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ values, relative }) => app.run(async page => {
  const changes = resolve(await getControls(page), values, relative)
  if (!Object.keys(changes).length) throw new Error('Не передано ни одного регулятора')
  await apply(page, changes)
  const now = await getControls(page)
  return text('Применено: ' + json(Object.fromEntries(now.filter(c => c.id in changes).map(c => [c.id, show(c)]))))
}))

server.registerTool('reset_controls', {
  title: 'Сбросить регуляторы',
  description: 'Без аргументов сбрасывает все ручные правки частей тела. region сбрасывает одну часть. include_general возвращает также силу переноса, отражение и отображение (модель остаётся прежней). Отменяется через history.',
  inputSchema: { region: z.string().optional(), side: z.enum(['L', 'R', 'both']).default('both'), include_general: z.boolean().default(false) },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, ({ region, side, include_general }) => app.run(async page => {
  if (region) await checkRegion(page, region)
  const targets = (await getControls(page)).filter(c => c.id !== 'sex' &&
    (c.region === 'general' ? include_general : (!region || c.region === region) && (side === 'both' || !c.side || c.side === side)))
  await apply(page, Object.fromEntries(targets.map(c => [c.id, c.default])))
  const done = targets.filter(c => c.value !== c.default).map(c => c.id).join(', ')
  return text(done ? `Сброшено: ${done}` : `Ручных правок не было. ${baseOf(await page.evaluate(() => window.__poseform.status()))}`)
}))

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
  const file = save_path && await checkTarget(save_path, '.jpg', overwrite)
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

server.registerTool('history', {
  title: 'Отмена и повтор',
  description: 'Отменяет или повторяет шаги. История общая с окном приложения, хранит 50 шагов.',
  inputSchema: { action: z.enum(['undo', 'redo']), steps: z.number().int().min(1).max(50).default(1) },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ action, steps }) => app.run(async page => {
  const r = await page.evaluate(([d, n]) => window.__poseform.history(d, n), [action === 'undo' ? -1 : 1, steps] as const)
  return text(`Шагов выполнено: ${r.moved} из ${steps}. Можно отменить: ${r.canUndo ? 'да' : 'нет'}, повторить: ${r.canRedo ? 'да' : 'нет'}`)
}))

interface Status { sex: number; model?: string; base: string; source?: { file?: string; photos?: { name: string; yaw?: number; pitch?: number }[] }; edits: number; undo: number; redo: number }
function baseOf({ base, source }: Status) {
  const photos = source?.photos?.map(p => p.name + (p.yaw === undefined ? '' : ` (yaw ${p.yaw}, pitch ${p.pitch})`)).join(', ')
  return 'Базовая поза: ' + ({ none: 'нет, модель в нейтральной стойке', sample: 'пример, с которым открывается студия', bones: 'готовые повороты костей из файла', window: 'фото, загруженное в окне приложения' }[base]
    ?? [source?.file && `файл ${source.file}`, photos && `фото ${photos}`].filter(Boolean).join('; ')) + '.'
}

const MALE_DAE = fileURLToPath(new URL('../models/MortimerGoth/MortimerGoth.dae', import.meta.url))
let customDae = '', photoFiles: string[] = [], lastBlend = ''

function currentDae(sex?: string) {
  if (sex === 'custom') return customDae
  if (sex === 'male') return MALE_DAE
  return customDae
}

function pathLines(sex?: string) {
  const dae = sex ? currentDae(sex) : customDae
  return [
    dae && `Модель DAE: ${dae}`,
    !sex && `Модель DAE (мужская): ${MALE_DAE}`,
    photoFiles.length && `Фото: ${photoFiles.join(', ')}`,
    lastBlend && `Blend: ${lastBlend}`,
  ].filter(Boolean) as string[]
}

const NAME_RE = /^[A-Za-z0-9_]+$/
const PREVIEW_VIEWS = (['front', 'three_quarter_left', 'model_left', 'back'] as const).map(toView)

async function collage(page: Page, cas = false) {
  return page.evaluate(a => window.__poseform.capture(a), {
    views: PREVIEW_VIEWS, columns: 4, labels: true, background: '#24262b', mime: 'image/jpeg',
    width: 400, height: 600, zoom: 1, grid: true, cas,
  }) as Promise<{ data: string; width: number; height: number }>
}

function withShot(message: string, shot: { data: string; width: number; height: number }) {
  const result = text(`${message}\n${shot.width}×${shot.height}: ${PREVIEW_VIEWS.map(v => v.label).join(', ')}`)
  result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
  return result
}

async function currentRig(page: Page, rig?: string) {
  if (rig) {
    const file = absolute(rig)
    if (!await stat(file).catch(() => null)) throw new Error(`Нет рига: ${file}`)
    const ext = extname(file).toLowerCase()
    if (ext !== '.dae' && ext !== '.blend') throw new Error('rig: нужен .dae или .blend')
    return file
  }
  const sex = SEX[Number((await getControls(page)).find(c => c.id === 'sex')!.value)]
  if (sex === 'custom') {
    if (!customDae) throw new Error('Своя модель загружена без пути. Передайте rig к .dae или .blend')
    return customDae
  }
  if (sex === 'male') return MALE_DAE
  throw new Error('Для встроенной женской модели укажите rig или сначала загрузите .dae через load_model')
}

server.registerTool('status', {
  title: 'Состояние сессии',
  description: 'Какая модель на экране, откуда взята базовая поза (пример, фото, файл), сколько ручных правок и шагов в истории. Печатает пути DAE, фото и последнего .blend, если они известны. Не открывает студию, если она закрыта. Вызывайте в начале новой задачи.',
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async () => {
  const extra = pathLines()
  if (!app.opened) return text(['Студия ещё не открыта. Она откроется при первом вызове другого инструмента, с позой из примера.', ...extra].join('\n'))
  return app.run(async page => {
    const s: Status = await page.evaluate(() => window.__poseform.status())
    return text([`Модель: ${SEX[s.sex]}${s.model ? ` (${s.model})` : ' (встроенная)'}.`, baseOf(s), `Ручных правок: ${s.edits}.`, `История: отменить можно ${s.undo}, повторить ${s.redo}.`, ...pathLines(SEX[s.sex])].join('\n'))
  })
})

server.registerTool('get_pose', {
  title: 'Итоговая поза',
  description: 'Где на самом деле находятся суставы и куда направлены кости: базовая поза вместе с правками. Углы и координаты те же, что в render: азимут 0 — к камере front, 90 — к её правому краю. effects показывает, куда сейчас сдвинет кисть, стопу или голову +10 на каждом регуляторе части тела: вызывайте перед подбором, знаки зависят от позы.',
  inputSchema: {
    fingers: z.boolean().default(false).describe('Добавить суставы пальцев'),
    effects: z.object({ region: z.enum(Object.keys(ENDS) as [string, ...string[]]), side: z.enum(['L', 'R']).default('L').describe('Для парных частей') }).optional()
      .describe('Например {"region": "arm", "side": "L"}; тогда вместо всей позы вернётся только этот расчёт'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, ({ fingers, effects }) => app.run(async page => {
  if (!effects) return text(describePose(await page.evaluate(() => window.__poseform.skeleton()) as Skeleton, fingers))
  const { region } = effects, paired = (await page.evaluate(() => window.__poseform.regions()) as { id: string; paired: boolean }[]).find(r => r.id === region)!.paired
  const side = paired ? effects.side : '', [end, twistEnd] = ENDS[region].map(n => (side && side + '_') + n)
  return text(describeEffects(await page.evaluate(a => window.__poseform.effects(...a), [region, side, end, twistEnd ?? end] as const) as Effect[]))
}))

server.registerTool('get_state', {
  title: 'Текущее состояние',
  description: 'Только ручные правки: регуляторы, отличающиеся от значений по умолчанию. Итоговые углы — в get_pose. path сохраняет позу целиком в .json для load_state.',
  inputSchema: { path: z.string().optional(), overwrite: z.boolean().default(false) },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ path, overwrite }) => app.run(async page => {
  const file = path && await checkTarget(path, '.json', overwrite)
  if (file) await write(file, await page.evaluate(() => window.__poseform.exportJson()))
  return text(`Изменено: ${json(changed(await getControls(page)))}${file ? `\nСохранено: ${file}` : ''}`)
}))

const point = z.array(z.number()).min(2).max(3).nullable()
const quaternion = z.array(z.number()).length(4).refine(q => Math.hypot(...q) > 1e-6, 'нулевой поворот')
const vector = z.array(z.number()).length(3)
const boneSchema = z.object({ name: z.string(), rotation: quaternion, position: vector.optional(), rest: vector.optional(), offset: vector.optional() })
const poseSchema = z.object({
  points: z.record(z.string(), point).optional(), world: z.array(point).optional(),
  left: z.array(point).optional(), right: z.array(point).optional(), left2: z.array(point).optional(), right2: z.array(point).optional(),
  expr: z.record(z.string(), z.number()).optional(), head: z.array(z.number()).length(3).optional(),
  aspect: z.number().positive().optional(), sample: z.boolean().optional(),
  bones: z.record(z.string(), quaternion).optional(),
  offsets: z.record(z.string(), vector).optional(),
  shifts: z.array(z.object({ name: z.string(), position: vector.optional() })).optional().catch(undefined), // older files
  source: z.object({ file: z.string().optional(), photos: z.array(z.object({ name: z.string(), yaw: z.number().optional(), pitch: z.number().optional() })).optional() }).optional().catch(undefined),
}).nullable()
const fileSchema = z.object({ state: z.record(z.string(), z.union([z.number(), z.boolean()])), pose: poseSchema,
  bones: z.array(boneSchema).default([]) })

const keepSchema = z.array(z.enum(PARTS)).min(1).optional()
  .describe('Части текущей позы, которые не брать из файла: body, hands, head, face')

async function baked(page: Page): Promise<PoseFile> {
  return JSON.parse(await page.evaluate(() => window.__poseform.exportJson()) as string)
}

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
  const file = absolute(path), ext = extname(file).toLowerCase()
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

server.registerTool('load_state', {
  title: 'Загрузить позу',
  description: 'Загружает .json, сохранённый через get_state, export или кнопку экспорта в приложении. Заменяет текущую позу; отменяется через history. Своя модель из load_model остаётся на экране. keep оставляет части текущей позы: body, hands, head, face.',
  inputSchema: { path: z.string(), keep: keepSchema },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ path, keep }) => app.run(async page => {
  const parsed = fileSchema.safeParse(JSON.parse(await readFile(absolute(path), 'utf8')))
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
  const file = absolute(path)
  if (extname(file).toLowerCase() !== '.blend') throw new Error('Нужен файл .blend')
  if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
  const { pose, report } = await readBlend(file, { action, frame, armature })
  const parsed = fileSchema.safeParse(pose)
  if (!parsed.success) throw new Error('Blender вернул позу, которую студия не приняла: ' + z.prettifyError(parsed.error))
  const restore = mirror ?? !!report?.pose_flipped
  const data = restore ? fileSchema.parse(flipPoseFile(parsed.data as PoseFile)) : parsed.data
  return app.run(async page => {
    const loaded = await applyPoseFile(page, file, data, true, keep)
    lastBlend = file
    const from = report ? [`арматура ${report.armature}`, report.action ? `Action ${report.action}` : 'текущая поза', `кадр ${report.frame}`, `костей ${report.bones}`, restore ? 'отражение: да' : 'отражение: нет'].join(', ') : ''
    const flipped = report?.pose_flipped ? '\nВ файле pose_flipped: в Blender поза показана как в CAS.' : ''
    const warn = report && report.axes_fit_error_cm > 2 ? `\nРиг заметно отличается от взрослого Sims 4 (${report.axes_fit_error_cm} см).` : ''
    const more = report && report.actions.length > 1 ? `\nВ файле Action: ${report.actions.join(', ')}.` : ''
    return withShot(`${loaded}${from ? `\nИз Blender: ${from}.` : ''}${flipped}${warn}${more}`, await collage(page))
  })
})

server.registerTool('inspect_package', {
  title: 'Состав пакета Sims 4',
  description: 'Показывает, что лежит в .package: CAS-замена клипа черты, набор Pose Player или смесь. Печатает ресурсы, имена клипов, FNV-64, число кадров на канал, snippet, STBL и иконку. Студию не открывает. Нужен Python 3.8+.',
  inputSchema: { path: z.string().describe('Файл .package') },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async ({ path }) => {
  const file = absolute(path)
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
  const file = absolute(path)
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
  const file = absolute(path)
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

server.registerTool('flip_pose', {
  title: 'Отразить позу',
  description: 'Отражает позу слева направо: левая и правая стороны меняются местами. Повторный вызов возвращает исходную позу. Без path отражается текущая поза в студии, одним шагом истории; правки после этого уже в костях, регуляторы с нуля. С path отражается файл .blend: ключи анимации снимаются, в сцене ставится или снимается метка pose_flipped. Пока pose_flipped истинна, поза в Blender показана как в CAS. Нужен Blender 2.93+.',
  inputSchema: {
    path: z.string().optional().describe('Файл .blend. Без него отражается текущая поза студии'),
    out: z.string().optional().describe('Куда сохранить отражённый .blend; иначе перезаписывается path'),
    overwrite: z.boolean().default(false).describe('Разрешить перезапись существующего файла'),
    armature: z.string().optional().describe('Имя объекта арматуры, если их несколько'),
  },
  annotations: { destructiveHint: false, openWorldHint: false },
}, async ({ path, out, overwrite, armature }) => {
  if (!path) {
    if (out) throw new Error('out задаётся вместе с path к .blend')
    if (armature) throw new Error('armature задаётся вместе с path к .blend')
    return app.run(async page => {
      const current = await baked(page)
      if (!current.bones.length) throw new Error('В текущей позе нет костей для отражения')
      const flipped = fileSchema.parse(flipPoseFile(current))
      const controls = await getControls(page)
      const defaults: Record<string, number | boolean> = await page.evaluate(() => window.__poseform.defaults())
      const sex = controls.find(c => c.id === 'sex')!
      const next = { ...defaults, sex: sex.value, texture: controls.find(c => c.id === 'texture')!.value, bones: controls.find(c => c.id === 'bones')!.value, body: 100, hands: 100, face: 100, mirror: false }
      if (flipped.pose) flipped.pose.source = { file: 'flip_pose' }
      await page.evaluate(([s, p, b, sex]) => window.__poseform.load(s, p, b, sex), [next, flipped.pose, flipped.bones, sex.value] as const)
      return text(`Поза отражена слева направо. Повторный flip_pose вернёт исходную. Регуляторы начинаются с нуля: отражение уже в костях.`)
    })
  }
  const file = absolute(path)
  if (extname(file).toLowerCase() !== '.blend') throw new Error('Нужен файл .blend')
  if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
  let target = file
  if (out) target = await checkTarget(out, '.blend', overwrite)
  else if (!overwrite) throw new Error(`Файл уже есть: ${file}. Для замены передайте overwrite: true или укажите out`)
  const { report } = await flipBlend(file, { out: out ? target : undefined, armature })
  const hands = report?.L_Hand && report.R_Hand ? ` Кисти: L ${report.L_Hand.join(', ')}, R ${report.R_Hand.join(', ')}.` : ''
  return text(`Отражено: ${report?.saved ?? target}. pose_flipped: ${report?.pose_flipped ? 'да, поза показана как в CAS' : 'нет, исходные стороны'}.${hands}`)
})

server.registerTool('apply_parts', {
  title: 'Взять части позы из файла',
  description: 'Берёт из файла только указанные части, остальное оставляет как сейчас. parts: body — корпус, руки и ноги без кистей; hands — кисти и пальцы; head — поворот головы; face — мимика. Файл .json, .blend или .package. Для .blend при нескольких Action сначала загрузите его через load_blend. Если источник .blend, в ответе тот же коллаж, что у load_blend.',
  inputSchema: {
    path: z.string().describe('.json, .blend или .package'),
    parts: z.array(z.enum(PARTS)).min(1).describe('Какие части взять из файла'),
  },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ path, parts }) => app.run(async page => {
  const { file, data, keepSex, note } = await readPosePath(path)
  const loaded = await applyPoseFile(page, file, data, keepSex, keepExcept(parts)) + note
  if (extname(file).toLowerCase() === '.blend') {
    lastBlend = file
    return withShot(loaded, await collage(page))
  }
  return text(loaded)
}))

const DEG = 180 / Math.PI
const wrap = (d: number) => ((d + 180) % 360 + 360) % 360 - 180
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
function headAngles(s: Skeleton) {
  const h = s.Head, c = s.Spine2
  return {
    yaw: Math.atan2(h.front[0], h.front[2]) * DEG,
    pitch: Math.asin(Math.max(-1, Math.min(1, h.front[1]))) * DEG,
    roll: Math.atan2(h.side[1], h.up[1]) * DEG,
    chestYaw: Math.atan2(c.front[0], c.front[2]) * DEG,
  }
}
const showHead = (a: ReturnType<typeof headAngles>) =>
  `Голова: поворот ${Math.round(a.yaw)}°, наклон ${Math.round(a.pitch)}°, завал ${Math.round(a.roll)}°. Грудь смотрит на ${Math.round(a.chestYaw)}°. Поворот 0 — к камере front, плюс — к левому боку модели.`

server.registerTool('set_head', {
  title: 'Поставить голову',
  description: 'Ставит голову в градусах итоговой позы, как в get_pose. yaw: 0 к камере front, плюс к левому боку модели. pitch: плюс вверх. roll: плюс завал. relative прибавляет к текущим углам. turn: other_side отражает поворот относительно груди. Недостающие оси не трогает.',
  inputSchema: {
    yaw: z.number().min(-180).max(180).optional().describe('Поворот, градусы'),
    pitch: z.number().min(-70).max(70).optional().describe('Наклон вверх/вниз, градусы'),
    roll: z.number().min(-70).max(70).optional().describe('Завал вбок, градусы'),
    relative: z.boolean().default(false).describe('Прибавить углы к текущим'),
    turn: z.enum(['other_side']).optional().describe('Повернуть голову в другую сторону относительно груди'),
  },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ yaw, pitch, roll, relative, turn }) => app.run(async page => {
  if (yaw === undefined && pitch === undefined && roll === undefined && !turn) throw new Error('Укажите yaw, pitch, roll или turn: other_side')
  if (turn && (yaw !== undefined || relative)) throw new Error('turn: other_side задаёт поворот сам, yaw и relative с ним не сочетаются')
  const read = async () => headAngles(await page.evaluate(() => window.__poseform.skeleton()) as Skeleton)
  const start = await read()
  const target = {
    yaw: turn ? start.chestYaw - wrap(start.yaw - start.chestYaw) : yaw === undefined ? undefined : relative ? start.yaw + yaw : yaw,
    pitch: pitch === undefined ? undefined : relative ? start.pitch + pitch : pitch,
    roll: roll === undefined ? undefined : relative ? start.roll + roll : roll,
  }
  if (target.yaw !== undefined) target.yaw = wrap(target.yaw)
  for (let i = 0; i < 8; i++) {
    const now = await read()
    const dy = target.yaw === undefined ? 0 : wrap(target.yaw - now.yaw)
    const dp = target.pitch === undefined ? 0 : target.pitch - now.pitch
    const dr = target.roll === undefined ? 0 : wrap(target.roll - now.roll)
    if (Math.abs(dy) < 1 && Math.abs(dp) < 1 && Math.abs(dr) < 1) break
    const controls = await getControls(page)
    const value = (id: string) => Number(controls.find(c => c.id === id)!.value)
    const next: Record<string, number> = {}
    if (target.yaw !== undefined) next.head__y = clamp(Math.round(value('head__y') + dy), -110, 110)
    if (target.pitch !== undefined) next.head__x = clamp(Math.round(value('head__x') - dp), -70, 70)
    if (target.roll !== undefined) next.head__z = clamp(Math.round(value('head__z') + dr), -70, 70)
    await apply(page, resolve(controls, next))
  }
  const done = await read()
  const miss = [
    target.yaw !== undefined && Math.abs(wrap(target.yaw - done.yaw)) >= 2 ? `поворот ${Math.round(done.yaw)}° вместо ${Math.round(target.yaw)}°` : '',
    target.pitch !== undefined && Math.abs(target.pitch - done.pitch) >= 2 ? `наклон ${Math.round(done.pitch)}° вместо ${Math.round(target.pitch)}°` : '',
    target.roll !== undefined && Math.abs(wrap(target.roll - done.roll)) >= 2 ? `завал ${Math.round(done.roll)}° вместо ${Math.round(target.roll)}°` : '',
  ].filter(Boolean)
  return text(`${showHead(done)}${miss.length ? `\nБлиже к цели регуляторы не пустили: ${miss.join(', ')}.` : ''}`)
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
  const r = await installModel(page, path, textures)
  customDae = r.file
  return text([
    `Загружено: ${r.name}, рост ${r.height.toFixed(2)} м, вершин ${r.vertices}. Поза сохранена.`,
    `Части: ${r.meshes.map((m: { name: string }) => m.name).join(', ')}`,
    `Текстуры: ${Object.entries(r.textures).filter(([, n]) => n).map(([role, n]) => `${role} — ${n}`).join(', ') || 'нет'}`,
    ...(r.missing.length ? [`Не найдены текстуры: ${r.missing.join(', ')}. Положите их рядом с .dae или передайте в textures.`] : []),
    ...r.warnings.map((w: string) => `Внимание: ${w}`),
  ].join('\n'))
}))

type Photo = RawPhoto & { message: string }
/** Degrees. Renders of one pose give 1–3, of different poses 3–6: two photos can hide a difference in the unknown depth. */
const MISMATCH = 5
function describePhoto(photo: Photo) {
  const { name, recognised, message, view } = photo, weak = weakJoints(photo)
  if (!recognised) return `${name}: не использовано. ${message}`
  if (!view) return `${name}: плечи не видны, взята только мимика, если она лучше, чем на других фото.`
  return `${name}: ракурс ${view.yaw}°, наклон камеры ${view.pitch}°, расхождение ${view.mismatch}°${view.mismatch >= MISMATCH ? ' — многовато: возможно, поза на фото разная или перепутаны стороны тела' : ''}${weak}`
}

async function readPhotos(path: string | string[], yaws?: number[]) {
  const paths = [path].flat()
  if (yaws && yaws.length !== paths.length) throw new Error(`Углов ${yaws.length}, а фото ${paths.length}: нужен один угол на фото`)
  return Promise.all(paths.map(async p => {
    const file = absolute(p), mime = MIME[extname(file).toLowerCase()]
    if (!mime) throw new Error(`${basename(file)}: нужен JPG, PNG, WebP или AVIF`)
    return { data: (await readFile(file)).toString('base64'), mime, name: basename(file) }
  }))
}
const photoPaths = z.union([z.string(), z.array(z.string()).min(1).max(8)])
const yawList = z.array(z.number().min(-360).max(360))

server.registerTool('load_reference', {
  title: 'Поза с фото',
  description: 'Распознаёт позу, кисти и мимику человека на фото и переносит на модель. Несколько фото одной и той же позы с разных сторон объединяются: так точнее глубина и видны закрытые части тела. Модель повёрнута так, как на первом фото, и стоит вертикально. Ракурс и наклон камеры подходят для yaw и pitch в render. Сверьте ракурсы в ответе с настоящими: малое расхождение не доказывает, что позы одинаковы. После переноса мимика по умолчанию подгоняется по точкам лица: так улыбка и брови не теряются, когда оценки MediaPipe слабее картинки. Фото остаются на компьютере, но модели MediaPipe скачиваются из интернета. Ручные правки сохраняются поверх новой позы.',
  inputSchema: {
    path: photoPaths.describe('JPG, PNG, WebP или AVIF: один путь или список до 8 ракурсов, первым — главный'),
    yaws: yawList.optional().describe('Известные углы камер в градусах, по одному на фото, как yaw в render: 0 спереди, 90 с её левого бока. Тогда ракурсы не подбираются, ищется только наклон камеры'),
    transfer: z.boolean().default(true).describe('false — только распознать'),
    fit_face: z.boolean().default(true).describe('После переноса подогнать мимику по точкам лица на фото. false — оставить только оценки MediaPipe'),
    save_points: z.string().optional().describe('Сохранить в .json найденные точки: 2D, 3D и уверенность по каждому фото'),
    overwrite: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ path, yaws, transfer, fit_face, save_points, overwrite }) => app.run(async page => {
  const files = await readPhotos(path, yaws), target = save_points && await checkTarget(save_points, '.json', overwrite)
  const { photos, transferred, joints }: { photos: Photo[]; transferred: boolean; joints?: number[][] } = await page.evaluate(([f, t, y]) => window.__poseform.reference(f, t, y ?? undefined), [files, transfer, yaws ?? null] as const)
  const report = photos.length === 1 && !yaws ? photos[0].message + (photos[0].recognised ? weakJoints(photos[0]) : '') : photos.map(describePhoto).join('\n')
  if (!photos.some(p => p.recognised)) throw new Error(`Поза не перенесена. ${report}`)
  photoFiles = [path].flat().map(p => absolute(p))
  if (target) await write(target, JSON.stringify(photoPoints(photos, joints), null, 1))
  let face = ''
  if (transferred && fit_face && photos.some(p => p.expression)) {
    try { face = '\n' + describeFaceRefined(await page.evaluate(() => window.__poseform.refineFace()) as FaceRefined) }
    catch (e) { face = `\nМимика не подогнана: ${(e as Error).message}` }
  }
  return text(`${report}${target ? `\nТочки сохранены: ${target}` : ''}\n${transferred ? 'Поза перенесена на модель.' : 'Поза не переносилась.'}${face}`)
}))

server.registerTool('evaluate_reference', {
  title: 'Ошибка позы по фото',
  description: 'Рендерит модель с ракурсов фото, распознаёт её тем же детектором и сравнивает: углы костей в градусах, положение суставов в процентах длины торса, отдельно разница пропорций. Без path берёт фото последнего load_reference. С path и без yaws первое фото считается снятым спереди (yaw 0). Позу не меняет. Одинаковые ошибки распознавания на фото и рендере цифры не покажут: проверяйте и compare_reference.',
  inputSchema: {
    path: photoPaths.optional().describe('Другие фото; они распознаются, но поза с них не переносится'),
    yaws: yawList.optional().describe('Известные углы камер для path'),
    save_path: z.string().optional().describe('Сохранить все числа в .json'), overwrite: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ path, yaws, save_path, overwrite }) => app.run(async page => {
  if (yaws && !path) throw new Error('yaws передаются вместе с path')
  const target = save_path && await checkTarget(save_path, '.json', overwrite)
  if (path) {
    const r: { photos: Photo[] } = await page.evaluate(([f, y]) => window.__poseform.reference(f, false, y ?? undefined), [await readPhotos(path, yaws), yaws ?? null] as const)
    if (!r.photos.some(p => p.recognised)) throw new Error('На этих фото человек не найден')
  }
  const result: Evaluation = await page.evaluate(() => window.__poseform.evaluate())
  if (target) await write(target, JSON.stringify(result, null, 1))
  return text(describeEvaluation(result) + (target ? `\nСохранено: ${target}` : ''))
}))

server.registerTool('compare_reference', {
  title: 'Модель рядом с фото',
  description: 'Картинка: фото последнего load_reference и модель с тех же ракурсов, в одном масштабе и месте. side — фото сверху, модель снизу; overlay — полупрозрачная модель поверх фото. Зелёные линии — суставы на фото, оранжевые — на модели; в подписи средняя ошибка углов.',
  inputSchema: {
    mode: z.enum(['side', 'overlay']).default('side'), lines: z.boolean().default(true).describe('Линии суставов'),
    width: z.number().int().min(128).max(1024).default(320).describe('Ширина одного кадра'), height: z.number().int().min(128).max(1024).default(480).describe('Высота одного кадра'),
    save_path: z.string().optional().describe('Также сохранить картинку в .jpg'), overwrite: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ save_path, overwrite, ...o }) => app.run(async page => {
  const file = save_path && await checkTarget(save_path, '.jpg', overwrite)
  const shot: { data: string; width: number; height: number; result: Evaluation } = await page.evaluate(a => window.__poseform.picture(a), o)
  if (file) await write(file, Buffer.from(shot.data, 'base64'))
  const result = text(`${shot.width}×${shot.height}. ${describeEvaluation(shot.result, true)}${file ? `\nСохранено: ${file}` : ''}`)
  result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
  return result
}))

server.registerTool('match_view', {
  title: 'Ракурс как на фото',
  description: 'Ищет yaw и pitch, с которых торс текущей модели виден примерно как на фото последнего load_reference. Руки и ноги не сравнивает: позы могут отличаться. Позу не меняет. С path сначала распознаёт фото без переноса. Найденные углы подходят для render. compare_reference по-прежнему снимает модель с ракурса самого фото.',
  inputSchema: {
    path: photoPaths.optional().describe('Другие фото; они распознаются, поза с них не переносится'),
    yaws: yawList.optional().describe('Известные углы камер для path'),
    save_path: z.string().optional().describe('Сохранить картинку: фото и модель с найденного ракурса'), overwrite: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ path, yaws, save_path, overwrite }) => app.run(async page => {
  if (yaws && !path) throw new Error('yaws передаются вместе с path')
  const file = save_path && await checkTarget(save_path, '.jpg', overwrite)
  if (path) {
    const r: { photos: Photo[] } = await page.evaluate(([f, y]) => window.__poseform.reference(f, false, y ?? undefined), [await readPhotos(path, yaws), yaws ?? null] as const)
    if (!r.photos.some(p => p.recognised)) throw new Error('На этих фото человек не найден')
  }
  const shot: { data: string; width: number; height: number; result: ViewMatch } = await page.evaluate(() => window.__poseform.matchPicture())
  if (file) await write(file, Buffer.from(shot.data, 'base64'))
  const result = text(`${shot.width}×${shot.height}. ${describeMatch(shot.result)}${file ? `\nСохранено: ${file}` : ''}`)
  result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
  return result
}))

server.registerTool('check_contact', {
  title: 'Касание стоп пола',
  description: 'Считает по сетке, касается ли каждая стопа пола: зазор подошвы, пятки и носка, высота лодыжки и тип опоры. Рендер не нужен. Если лодыжка заметно выше, чем у стоящей стопы, пишет, что одними регуляторами стопы подошву не опустить. Позу не меняет.',
  inputSchema: { side: z.enum(['L', 'R', 'both']).default('both').describe('Стопа модели') },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, ({ side }) => app.run(async page => text(describeContact(await page.evaluate(() => window.__poseform.footContact()) as GroundContact, side))))

server.registerTool('check_intersections', {
  title: 'Пересечения частей тела',
  description: 'Проверяет, не ушли ли кисти и предплечья в тело, одежду или другую руку, а голень — в другую ногу. Показывает долю части внутри, глубину и куда сдвигать. Одежда с открытыми краями (пиджак, юбка) может давать неточный ответ: проверяйте рендером.',
  annotations: { readOnlyHint: true, openWorldHint: false },
}, () => app.run(async page => text(describeClashes(await page.evaluate(() => window.__poseform.intersections()) as Clash[]))))

server.registerTool('check_pose', {
  title: 'Сломанные суставы и искажения лица',
  description: 'Сравнивает сгиб, отклонение вбок и скрутку каждого сустава с пределами человеческого тела: колено или локоть согнуты вбок или назад, кисть или фаланга провёрнута вокруг кости. На лице ищет вывернутую челюсть, разъехавшиеся глаза, перекрученные веки, излом бровей и слишком сильные сдвиги губ, щёк и носа. Называет кость, угол или сдвиг, норму и регулятор, который вернёт в норму. Проверяет корпус, руки, ноги, пальцы (кроме большого) и лицо. Рендер не нужен, поза не меняется. Вызывайте после переноса с фото, загрузки позы и крупных правок.',
  inputSchema: { part: z.enum(['all', 'body', 'face']).default('all').describe('Что проверять: всё, только тело или только лицо вместе с шеей и головой') },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, ({ part }) => app.run(async page => text(describePoseCheck(await page.evaluate(p => window.__poseform.checkPose(false, p), part) as PoseCheck))))

server.registerTool('place_hand', {
  title: 'Поставить кисть',
  description: 'Подбирает плечо, локоть и запястье, чтобы ладонь легла на место на теле, не заходя внутрь. Меняет обычные регуляторы этой руки одним шагом истории, пальцы не трогает. Если место недостижимо, ставит как можно ближе и сообщает промах.',
  inputSchema: {
    side: z.enum(['L', 'R']).describe('Рука модели'),
    target: z.union([z.enum(PLACES), z.object({ bone: z.string().describe('Например Spine0, Pelvis, Head, R_Thigh'), offset: z.array(z.number().min(-150).max(150)).length(3).describe('Сантиметры по осям кости: к левому боку модели, вверх, вперёд') })])
      .describe('Готовое место (hip, thigh, cheek — на стороне этой руки) или точка относительно кости'),
    palm: z.enum(['in', 'out', 'keep']).default('in').describe('in — ладонью к телу, out — тыльной стороной, keep — разворот не важен'),
  },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ side, target, palm }) => app.run(async page => {
  const r: { miss: number; changed: Record<string, number>; clash: Clash[] } = await page.evaluate(a => window.__poseform.placeHand(...a), [side, target, palm] as const)
  return text(`${r.miss < 3 ? 'Кисть на месте' : 'До места не дотянулась'}: промах ${r.miss.toFixed(1)} см.\nРегуляторы: ${json(r.changed)}\n${describeClashes(r.clash)}`)
}))

server.registerTool('resolve_intersections', {
  title: 'Убрать пересечения рук',
  description: 'Выводит кисти и предплечья из тела, одежды и другой руки, как можно меньше меняя позу: подбирает регуляторы и проверяет результат всей сеткой. Один шаг истории. Касания (до 3% части или 0,7 см) оставляет. Ноги не двигает.',
  inputSchema: { side: z.enum(['L', 'R', 'both']).default('both') },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ side }) => app.run(async page => {
  const r: Resolved = await page.evaluate(s => window.__poseform.resolveIntersections(s), side === 'both' ? ['L', 'R'] : [side])
  return text(describeResolved(r))
}))

server.registerTool('refine_face_to_reference', {
  title: 'Подогнать мимику по фото',
  description: 'Подбирает регуляторы лица так, чтобы детектор видел на модели ту же улыбку, брови, веки и взгляд, что на фото. Каждый шаг проверяется рендером; если лучше не стало, лицо не меняется. Один шаг истории. Без path берёт лицо последнего load_reference. Нужен, когда оценки MediaPipe слабее видимой мимики, в том числе на рисованных и игровых лицах.',
  inputSchema: {
    path: z.string().optional().describe('Другое фото лица; поза тела с него не переносится'),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ path }) => app.run(async page => {
  const file = path ? (await readPhotos(path))[0] : null
  const result: FaceRefined = await page.evaluate(f => window.__poseform.refineFace(f ?? undefined), file)
  return text(describeFaceRefined(result))
}))

server.registerTool('refine_to_reference', {
  title: 'Довести по фото',
  description: 'Подбирает регуляторы руки или ноги так, чтобы детектор видел модель как на фото последнего load_reference. Каждый шаг проверяется рендером; если лучше не стало, поза не меняется. Один шаг истории. Доводит направления костей; разворот ладони и пальцы не трогает. Точнее всего с несколькими ракурсами: по одному фото глубина остаётся догадкой.',
  inputSchema: {
    region: z.enum(['arm', 'forearm', 'leg', 'foot']).describe('arm — плечо и локоть, forearm — только предплечье, leg — вся нога со стопой, foot — только стопа'),
    side: z.enum(['L', 'R', 'both']),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ region, side }) => app.run(async page => {
  const r: Refined = await page.evaluate(([a, s]) => window.__poseform.refine(a, s), [region, side === 'both' ? ['L', 'R'] : [side]] as const)
  return text(describeRefined(r))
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
    const targets = await Promise.all(shots.map(s => checkTarget(s.path, '.png', overwrite))) // all before the first write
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
  const file = await checkTarget(path, `.${format}`, overwrite)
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
  for (const e of kind === 'package' ? ['.package'] : ['.clip', '.clipheader']) targets[e] = await checkTarget(e === ext ? path : base + e, e, overwrite)
  const source = template && absolute(template)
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

const PLAYER_NAME = /^[A-Za-z0-9_:]+$/
async function posePlayerIcon(page: Page, icon?: string) {
  if (icon) {
    const file = absolute(icon)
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
  const file = await checkTarget(path, '.package', overwrite)
  if (!PLAYER_NAME.test(pack_name) || !PLAYER_NAME.test(pose_name)) throw new Error('Имя набора и клипа: латиница, цифры, _ и :')
  if (/^a_cas_/i.test(pose_name)) throw new Error('Имя клипа набора не должно быть клипом черты CAS')
  const source = template && absolute(template)
  if (source && !await stat(source).catch(() => null)) throw new Error(`Нет шаблона: ${source}`)
  const samplePath = sample && absolute(sample)
  if (samplePath && !await stat(samplePath).catch(() => null)) throw new Error(`Нет образца: ${samplePath}`)
  const pose = await page.evaluate(() => window.__poseform.exportJson()) as string
  const built = await buildPosePlayer(pose, await posePlayerIcon(page, icon), {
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
  const file = await checkTarget(path, '.blend', overwrite)
  const action = name ?? basename(file, extname(file))
  if (!NAME_RE.test(action)) throw new Error(`Имя Action станет именем клипа, в нём допустимы только латиница, цифры и _: ${action}`)
  const source = await currentRig(page, rig)
  const pose = await page.evaluate(() => window.__poseform.exportJson()) as string
  const report = await writeBlend(pose, { rig: source, out: file, name: action })
  lastBlend = file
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
  const folder = absolute(path)
  const existing = await stat(folder).catch(() => null)
  if (existing && !existing.isDirectory()) throw new Error(`Нужна папка, а не файл: ${folder}`)
  const source = template && absolute(template)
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
    const rig = await currentRig(page)
    const report = await writeBlend(pose, { rig, out: files.blend, name })
    lastBlend = files.blend
    blend = { path: files.blend, rig, bones: report.bones, worst_cm: report.worst_cm }
  } catch (e) {
    blend = { skipped: (e as Error).message }
  }
  const manifest = {
    model: { sex, name: model.model ?? null, dae: currentDae(sex) || null },
    photos: photoFiles,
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

return server
}

function flag(name: string) {
  const eq = process.argv.find(a => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = process.argv.indexOf(name)
  const next = i >= 0 ? process.argv[i + 1] : undefined
  return next && !next.startsWith('-') ? next : undefined
}

function httpListen() {
  const raw = flag('--http')
  if (raw === undefined && !process.argv.includes('--http') && process.env.POSEFORM_HTTP !== '1') return null
  const bind = raw || process.env.POSEFORM_HTTP_BIND || ''
  const portFlag = flag('--port') || process.env.POSEFORM_HTTP_PORT
  let host = DEFAULT_HTTP_HOST, port = Number(portFlag || DEFAULT_HTTP_PORT)
  if (bind.includes(':')) {
    const [h, p] = bind.split(':')
    if (h) host = h
    if (p) port = Number(p)
  } else if (bind && bind !== '1') {
    if (/^\d+$/.test(bind)) port = Number(bind)
    else host = bind
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Некорректный порт HTTP: ${portFlag || bind}`)
  return { host, port, token: process.env.POSEFORM_MCP_TOKEN }
}

let closing = false
let http: Awaited<ReturnType<typeof listenHttp>> | undefined
async function shutdown() {
  if (closing) return
  closing = true
  await http?.close()
  await app.close()
  process.exit(0)
}
process.on('SIGINT', shutdown).on('SIGTERM', shutdown)

const bind = httpListen()
if (bind) {
  // -p agents come and go; closing stdin must not stop the studio.
  http = await listenHttp({ ...bind, createServer })
} else {
  process.stdin.on('end', shutdown).on('close', shutdown)
  await createServer().connect(new StdioServerTransport())
}
