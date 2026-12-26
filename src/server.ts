#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, resolve as absolute } from 'node:path'
import { z } from 'zod'
import { PoseformApp } from './app.ts'
import { changed, describe, GROUPS, groupOf, resolve, SEX, show, type Control, type Value } from './controls.ts'
import { installModel, MIME } from './model-files.ts'
import type { Page } from 'playwright'

const app = new PoseformApp(process.argv.includes('--headless') || process.env.POSEFORM_HEADLESS === '1')
const server = new McpServer({ name: 'poseform', version: '0.1.0' }, {
  instructions: `Управление Poseform — 3D-студией поз. Порядок работы: list_controls → set_controls → render → правки.
Регуляторы частей тела добавляются к базовой позе (при старте это поза из примера). Чтобы лепить позу с нуля, поставьте body, hands и face в 0.
L и R — стороны самой модели, не зрителя: на виде front левая рука модели справа на картинке.
Знак углов проще проверить рендером. Позу смотрите минимум с двух ракурсов: по одному глубина не видна.`,
})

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
  return text(`Сброшено: ${targets.filter(c => c.value !== c.default).map(c => c.id).join(', ') || 'всё уже было по умолчанию'}`)
}))

server.registerTool('render', {
  title: 'Рендер с ракурсов',
  description: 'Картинка текущей позы с одного или нескольких ракурсов (коллаж). Вид в окне пользователя не меняется. focus даёт крупный план части тела.',
  inputSchema: {
    views: z.array(viewSchema).min(1).max(8).default(['front', 'three_quarter_left', 'model_left', 'back']),
    focus: focusSchema.optional(),
    zoom: z.number().min(0.35).max(4).default(1).describe('Множитель масштаба'),
    width: z.number().int().min(128).max(1536).optional().describe('Ширина одного кадра'),
    height: z.number().int().min(128).max(1536).optional().describe('Высота одного кадра'),
    skeleton: z.boolean().optional().describe('Показать кости только на этом рендере'),
    textures: z.boolean().optional().describe('false — серая модель, форма читается лучше'),
    grid: z.boolean().default(true),
    save_path: z.string().optional().describe('Также сохранить картинку в .jpg'),
    overwrite: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ views, focus, save_path, overwrite, width, height, ...o }) => app.run(async page => {
  if (focus) await checkRegion(page, focus.region)
  const file = save_path && await checkTarget(save_path, '.jpg', overwrite)
  const single = views.length === 1
  const shot: { data: string; width: number; height: number } = await page.evaluate(a => window.__poseform.capture(a), {
    ...o, focus, views: views.map(toView), columns: 4, labels: true, background: '#24262b', mime: 'image/jpeg',
    width: width ?? (single ? 768 : 400), height: height ?? (single ? 1024 : 600),
  })
  if (file) await write(file, Buffer.from(shot.data, 'base64'))
  const result = text(`${shot.width}×${shot.height}: ${views.map(v => toView(v).label).join(', ')}${file ? `\nСохранено: ${file}` : ''}`)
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

server.registerTool('get_state', {
  title: 'Текущее состояние',
  description: 'Регуляторы, отличающиеся от значений по умолчанию. path сохраняет позу целиком в .json для load_state.',
  inputSchema: { path: z.string().optional(), overwrite: z.boolean().default(false) },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ path, overwrite }) => app.run(async page => {
  const file = path && await checkTarget(path, '.json', overwrite)
  if (file) await write(file, await page.evaluate(() => window.__poseform.exportJson()))
  return text(`Изменено: ${json(changed(await getControls(page)))}${file ? `\nСохранено: ${file}` : ''}`)
}))

const point = z.array(z.number()).min(2).max(3).nullable()
const quaternion = z.array(z.number()).length(4).refine(q => Math.hypot(...q) > 1e-6, 'нулевой поворот')
const poseSchema = z.object({
  points: z.record(z.string(), point).optional(), world: z.array(point).optional(),
  left: z.array(point).optional(), right: z.array(point).optional(), left2: z.array(point).optional(), right2: z.array(point).optional(),
  expr: z.record(z.string(), z.number()).optional(), head: z.array(z.number()).length(3).optional(),
  aspect: z.number().positive().optional(), sample: z.boolean().optional(),
  bones: z.record(z.string(), quaternion).optional(),
}).nullable()
const fileSchema = z.object({ state: z.record(z.string(), z.union([z.number(), z.boolean()])), pose: poseSchema,
  bones: z.array(z.object({ name: z.string(), rotation: quaternion })).default([]) })

server.registerTool('load_state', {
  title: 'Загрузить позу',
  description: 'Загружает .json, сохранённый через get_state, export или кнопку экспорта в приложении. Заменяет текущую позу; отменяется через history. Своя модель из load_model остаётся на экране.',
  inputSchema: { path: z.string() },
  annotations: { destructiveHint: false, openWorldHint: false },
}, ({ path }) => app.run(async page => {
  const parsed = fileSchema.safeParse(JSON.parse(await readFile(absolute(path), 'utf8')))
  if (!parsed.success) throw new Error('Это не файл позы Poseform: ' + z.prettifyError(parsed.error))
  const controls = await getControls(page)
  const values: Record<string, Value> = { ...parsed.data.state }
  if ('sex' in values) values.sex = SEX[Number(values.sex)] ?? 'неизвестно'
  // The pose does not contain the model itself.
  const absent = values.sex === 'custom' && !controls.find(c => c.id === 'sex')!.options!.includes('custom')
  if (absent) values.sex = 'female'
  // A pose made on a built-in model is meant for whatever model is on screen: do not take the user's own one away.
  const own = controls.find(c => c.id === 'sex')!.value === SEX.indexOf('custom')
  if (own) values.sex = 'custom'
  const defaults: Record<string, number | boolean> = await page.evaluate(() => window.__poseform.defaults())
  const next = { ...defaults, ...resolve(controls, values) }, saved = Number(parsed.data.state.sex)
  const differs: number = await page.evaluate(([s, p, b, sex]) => window.__poseform.load(s, p, b, sex),
    [next, parsed.data.pose, parsed.data.bones, saved === 0 || saved === 1 ? saved : next.sex] as const)
  return text(`Загружено. Изменено относительно умолчаний: ${json(changed(await getControls(page)))}${absent ? '\nПоза сохранена со своей моделью, она сейчас не загружена: показана встроенная. Загрузите модель через load_model, поза останется.' : ''}${differs ? `\nПоза взята из готовых поворотов костей: по точкам фото здесь получилось бы иначе (до ${differs}°). Правки из файла уже в неё входят, регуляторы начинаются с нуля.` : ''}`)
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
  return text([
    `Загружено: ${r.name}, рост ${r.height.toFixed(2)} м, вершин ${r.vertices}. Поза сохранена.`,
    `Части: ${r.meshes.map((m: { name: string }) => m.name).join(', ')}`,
    `Текстуры: ${Object.entries(r.textures).filter(([, n]) => n).map(([role, n]) => `${role} — ${n}`).join(', ') || 'нет'}`,
    ...(r.missing.length ? [`Не найдены текстуры: ${r.missing.join(', ')}. Положите их рядом с .dae или передайте в textures.`] : []),
    ...r.warnings.map((w: string) => `Внимание: ${w}`),
  ].join('\n'))
}))

type Photo = { name: string; recognised: boolean; message: string; view?: { yaw: number; pitch: number; mismatch: number } | null }
/** Degrees. Renders of one pose give 1–3, of different poses 3–6: two photos can hide a difference in the unknown depth. */
const MISMATCH = 5
function describePhoto({ name, recognised, message, view }: Photo) {
  if (!recognised) return `${name}: не использовано. ${message}`
  if (!view) return `${name}: плечи не видны, взята только мимика, если она лучше, чем на других фото.`
  return `${name}: ракурс ${view.yaw}°, наклон камеры ${view.pitch}°, расхождение ${view.mismatch}°${view.mismatch >= MISMATCH ? ' — многовато: возможно, поза на фото разная или перепутаны стороны тела' : ''}`
}

server.registerTool('load_reference', {
  title: 'Поза с фото',
  description: 'Распознаёт позу, кисти и мимику человека на фото и переносит на модель. Несколько фото одной и той же позы с разных сторон объединяются: так точнее глубина и видны закрытые части тела. Модель повёрнута так, как на первом фото, и стоит вертикально. Ракурс и наклон камеры подходят для yaw и pitch в render. Сверьте ракурсы в ответе с настоящими: малое расхождение не доказывает, что позы одинаковы. Фото остаются на компьютере, но модели MediaPipe скачиваются из интернета. Ручные правки сохраняются поверх новой позы.',
  inputSchema: {
    path: z.union([z.string(), z.array(z.string()).min(1).max(8)]).describe('JPG, PNG, WebP или AVIF: один путь или список до 8 ракурсов, первым — главный'),
    transfer: z.boolean().default(true).describe('false — только распознать'),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, ({ path, transfer }) => app.run(async page => {
  const files = await Promise.all([path].flat().map(async p => {
    const file = absolute(p), mime = MIME[extname(file).toLowerCase()]
    if (!mime) throw new Error(`${basename(file)}: нужен JPG, PNG, WebP или AVIF`)
    return { data: (await readFile(file)).toString('base64'), mime, name: basename(file) }
  }))
  const { photos, transferred }: { photos: Photo[]; transferred: boolean } = await page.evaluate(([f, t]) => window.__poseform.reference(f, t), [files, transfer] as const)
  const report = photos.length === 1 ? photos[0].message : photos.map(describePhoto).join('\n')
  if (!photos.some(p => p.recognised)) throw new Error(`Поза не перенесена. ${report}`)
  return text(`${report}\n${transferred ? 'Поза перенесена на модель.' : 'Поза не переносилась.'}`)
}))

server.registerTool('export', {
  title: 'Экспорт',
  description: 'Сохраняет файл: glb — 3D-модель со скелетом, png — вид с прозрачным фоном, json — поза и кости.',
  inputSchema: {
    format: z.enum(['glb', 'png', 'json']), path: z.string(), overwrite: z.boolean().default(false),
    view: viewSchema.default('front').describe('Только для png'),
    width: z.number().int().min(128).max(4096).default(1536).describe('Только для png'),
    height: z.number().int().min(128).max(4096).default(2048).describe('Только для png'),
  },
  annotations: { destructiveHint: true, openWorldHint: false },
}, ({ format, path, overwrite, view, width, height }) => app.run(async page => {
  const file = await checkTarget(path, `.${format}`, overwrite)
  let data: string | Buffer
  if (format === 'json') data = await page.evaluate(() => window.__poseform.exportJson()) as string
  else if (format === 'glb') data = Buffer.from(await page.evaluate(() => window.__poseform.exportGlb()), 'base64')
  else data = Buffer.from((await page.evaluate(a => window.__poseform.capture(a),
    { views: [toView(view)], columns: 1, width, height, zoom: 1, grid: false, labels: false, background: null, mime: 'image/png' })).data, 'base64')
  await write(file, data)
  return text(`Сохранено: ${file} (${Math.round(Buffer.byteLength(data) / 1024)} КБ)`)
}))

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  await app.close()
  process.exit(0)
}
process.on('SIGINT', shutdown).on('SIGTERM', shutdown)
process.stdin.on('end', shutdown).on('close', shutdown)
await server.connect(new StdioServerTransport())
