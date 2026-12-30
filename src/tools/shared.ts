// What the tool modules have in common: the studio, answers, files and camera angles.
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, resolve as absolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { PoseformApp } from '../app.ts'
import { SEX, type Control } from '../controls.ts'
import { installModel } from '../model-files.ts'
import type { PoseFile } from '../parts.ts'
import { Autosave, VersionStore, type Content, type Saved, type Sources } from '../versions.ts'
import type { Page } from 'playwright'

/** Where the things in the studio came from. The studio is one for all connections, so this is too. */
export const sources: Sources = { customDae: '', customTextures: {}, photoFiles: [], lastBlend: '' }

export const store = new VersionStore(absolute(process.env.POSEFORM_DATA || fileURLToPath(new URL('../../sessions', import.meta.url))))
const autosave = new Autosave(store, () => sources)

/** The pose a studio opened now will start with; nothing means the example. */
export const lastPose = async () => autosave.last ?? (process.env.POSEFORM_RESTORE === '0' ? undefined : await store.last())

export const content = (page: Page): Promise<Content> => page.evaluate(() => window.__poseform.content())

/** Local time of a saved pose. */
export const when = (at: string) => at ? new Date(at).toLocaleString('sv-SE') : 'время неизвестно'

/**
 * Puts a saved pose on the model as one step of the history; returns remarks for the agent.
 * A model the user has on screen stays, the way load_state leaves it.
 */
export async function putSaved(page: Page, saved: Saved) {
  const notes: string[] = [], custom = SEX.indexOf('custom')
  const now = await content(page), defaults: Content['state'] = await page.evaluate(() => window.__poseform.defaults())
  let available = !!now.model, middle = false
  if (!available && saved.model) {
    const { customDae, customTextures } = saved.sources
    if (basename(customDae) !== saved.model) notes.push(`Модель ${saved.model} загружали в окне, путь к ней неизвестен. Загрузите её через load_model, поза останется.`)
    else try {
      await installModel(page, customDae, customTextures)
      Object.assign(sources, { customDae, customTextures })
      available = middle = true
    } catch (e) { notes.push(`Модель ${customDae} не загрузилась: ${(e as Error).message}. Загрузите её через load_model, поза останется.`) }
  }
  // Controls that no longer exist are dropped, new ones keep their default.
  const state = { ...defaults, ...Object.fromEntries(Object.entries(saved.state).filter(([id]) => id in defaults)) }
  if (now.model && now.state.sex === custom) state.sex = custom
  if (state.sex === custom && !available) state.sex = 0
  await apply(page, state as Record<string, number | boolean>, saved.pose)
  if (middle) await page.evaluate(() => window.__poseform.forgetPrevious())
  return notes
}

export const app = new PoseformApp(process.argv.includes('--headless') || process.env.POSEFORM_HEADLESS === '1', {
  autosave,
  async restore(page) {
    const last = await lastPose()
    if (!last) return ''
    Object.assign(sources, structuredClone(last.saved.sources), { customDae: '', customTextures: {} }) // the model is set once it is loaded
    const notes = await putSaved(page, last.saved)
    const photos = sources.photoFiles
    return [`восстановлена последняя поза, автоснимок ${last.id} (${when(last.saved.at)}). История начата заново: history undo ставит позу из примера.`, ...notes,
      ...(photos.length ? [`Для compare_reference и доводки распознайте фото снова, load_reference с transfer: false: ${photos.join(', ')}`] : [])].join('\n')
  },
})


export const getControls = (page: Page): Promise<Control[]> => page.evaluate(() => window.__poseform.controls())

export const text = (value: string): CallToolResult => {
  const notice = app.takeNotice()
  return { content: [{ type: 'text', text: notice ? `${notice}\n${value}` : value }] }
}

export const json = (value: unknown) => JSON.stringify(value)

export async function apply(page: Page, state: Record<string, number | boolean>, pose?: unknown) {
  await page.evaluate(([s, p, hasPose]) => window.__poseform.apply(s, hasPose ? p : undefined), [state, pose ?? null, pose !== undefined] as const)
}

export async function checkTarget(path: string, ext: string, overwrite: boolean) {
  const file = absolute(path)
  if (extname(file).toLowerCase() !== ext) throw new Error(`Имя файла должно заканчиваться на ${ext}`)
  if (!overwrite && await stat(file).catch(() => null)) throw new Error(`Файл уже есть: ${file}. Для замены передайте overwrite: true`)
  return file
}

export async function write(file: string, data: string | Buffer) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, data)
}

const VIEWS = {
  front: [0, 1.5], back: [180, 1.5], model_left: [90, 1.5], model_right: [-90, 1.5],
  three_quarter_left: [41, 1.5], three_quarter_right: [-41, 1.5], top: [0, 85], low: [0, -12],
} as const

const viewName = z.enum(Object.keys(VIEWS) as [keyof typeof VIEWS, ...(keyof typeof VIEWS)[]])

export const viewSchema = z.union([viewName, z.object({
  yaw: z.number().min(-360).max(360).describe('Градусы вокруг модели: 0 спереди, 90 с её левого бока, 180 сзади'),
  pitch: z.number().min(-85).max(85).default(1.5).describe('Градусы: плюс — камера сверху, минус — снизу'),
})])

export const toView = (v: z.infer<typeof viewSchema>) => typeof v === 'string'
  ? { yaw: VIEWS[v][0], pitch: VIEWS[v][1], label: v }
  : { ...v, label: `yaw ${v.yaw} pitch ${v.pitch}` }

export async function checkRegion(page: Page, id: string) {
  const regions: { id: string }[] = await page.evaluate(() => window.__poseform.regions())
  if (!regions.some(r => r.id === id)) throw new Error(`Нет части тела "${id}". Есть: ${regions.map(r => r.id).join(', ')}`)
}

export interface Status { sex: number; model?: string; base: string; source?: { file?: string; photos?: { name: string; yaw?: number; pitch?: number }[] }; edits: number; undo: number; redo: number }

export function baseOf({ base, source }: Pick<Status, 'base' | 'source'>) {
  const photos = source?.photos?.map(p => p.name + (p.yaw === undefined ? '' : ` (yaw ${p.yaw}, pitch ${p.pitch})`)).join(', ')
  return 'Базовая поза: ' + ({ none: 'нет, модель в нейтральной стойке', sample: 'пример, с которым открывается студия', bones: 'готовые повороты костей из файла', window: 'фото, загруженное в окне приложения' }[base]
    ?? [source?.file && `файл ${source.file}`, photos && `фото ${photos}`].filter(Boolean).join('; ')) + '.'
}

export const MALE_DAE = fileURLToPath(new URL('../../models/MortimerGoth/MortimerGoth.dae', import.meta.url))

export function currentDae(sex?: string) {
  if (sex === 'custom') return sources.customDae
  if (sex === 'male') return MALE_DAE
  return sources.customDae
}

export async function baked(page: Page): Promise<PoseFile> {
  return JSON.parse(await page.evaluate(() => window.__poseform.exportJson()) as string)
}
