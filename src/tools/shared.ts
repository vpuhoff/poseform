// What the tool modules have in common: the studio, answers, files and camera angles.
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { existsSync } from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve as absolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { PoseformApp } from '../app.ts'
import { SharedBrowser } from '../browser.ts'
import { SEX, type Control } from '../controls.ts'
import { FileLinks, FileStore, inside } from '../files.ts'
import { installModel } from '../model-files.ts'
import type { PoseFile } from '../parts.ts'
import { SessionStore } from '../session.ts'
import { Autosave, VersionStore, type Content, type Saved, type Sources } from '../versions.ts'
import type { Page } from 'playwright'

const DATA = absolute(process.env.POSEFORM_DATA || fileURLToPath(new URL('../../sessions', import.meta.url)))

/** The server is on another machine: clients see only the files of their studio and send them through upload_file. */
export const REMOTE = process.env.POSEFORM_REMOTE === '1'
/** Models that come with the server; a remote client may read them too. */
const MODELS = fileURLToPath(new URL('../../models', import.meta.url))

/** A setting from the environment: a number not below `min`. */
function setting(name: string, fallback: number, min: number) {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number(raw)
  if (!(value >= min)) throw new Error(`${name}: нужно число от ${min}, получено "${raw}"`)
  return value
}

export const content = (page: Page): Promise<Content> => page.evaluate(() => window.__poseform.content())

/** Local time of a saved pose. */
export const when = (at: string) => at ? new Date(at).toLocaleString('sv-SE') : 'время неизвестно'

/**
 * What belongs to one studio: its page, pose, snapshots and versions, and where its things came from.
 * Connections to the same address share a studio; studios know nothing of each other.
 */
export class Studio {
  readonly name: string
  readonly sources: Sources = { customDae: '', customTextures: {}, photoFiles: [], lastBlend: '' }
  readonly store: VersionStore
  readonly app: PoseformApp
  /** Files sent by the client and made for it. */
  readonly files: FileStore
  #autosave: Autosave
  #session: SessionStore

  constructor(name: string, browser: SharedBrowser) {
    this.name = name
    // The studio without a name keeps its poses where they were before there were others.
    const dir = name ? join(DATA, 'studios', name) : DATA
    this.store = new VersionStore(dir)
    this.files = new FileStore(join(dir, 'files'))
    this.#session = new SessionStore(dir)
    this.#autosave = new Autosave(this.store, () => this.sources)
    this.app = new PoseformApp(browser, { autosave: this.#autosave, restore: page => this.#restore(page), park: page => this.#park(page) }, name)
  }

  /** The file a client means. On a remote server it must be in the folder of the studio, or, to read only, among the built-in models. */
  path(path: string, write = false) {
    if (!REMOTE) return absolute(path)
    const file = absolute(this.files.dir, path)
    if (!inside(this.files.dir, file) && (write || !inside(MODELS, file))) throw new Error(`Сервер удалённый и видит только файлы своей студии, а не ${path}. ${write ? 'Укажите простое имя, например pose.blend, и заберите файл через download_file' : 'Отправьте файл через upload_file и укажите его имя'}`)
    if (!write && !existsSync(file)) throw new Error(`В студии нет файла ${path}. Отправьте его через upload_file; что уже есть, показывает list_files`)
    return file
  }

  /** The file to write to, checked before the work starts. */
  target(path: string, ext: string, overwrite: boolean) { return checkTarget(this.path(path, true), ext, overwrite) }

  /** An answer of a tool, after what the agent has to know about the studio itself. */
  text = (value: string): CallToolResult => {
    const notice = this.app.takeNotice()
    return { content: [{ type: 'text', text: notice ? `${notice}\n${value}` : value }] }
  }

  /** The pose the studio opened now will start with; nothing means the example. */
  async lastPose() { return this.#autosave.last ?? (process.env.POSEFORM_RESTORE === '0' ? undefined : await this.store.last()) }

  currentDae(sex?: string) { return sex === 'male' ? MALE_DAE : this.sources.customDae }

  /** The file of the user's own model to read now: the copy if the original is gone. */
  async customFile() {
    const { customDae: dae, customTextures: textures } = this.sources
    if (!dae || await stat(dae).catch(() => null)) return dae
    return (await this.#session.keptModel({ dae, textures }))?.dae ?? dae
  }

  /** load_model: shows the model and keeps a copy of its files instead of the previous one. `textures` are the ones given by hand. */
  async loadModel(page: Page, path: string, textures: Record<string, string>) {
    const model = await installModel(page, path, textures)
    Object.assign(this.sources, { customDae: model.file, customTextures: textures })
    let problem = ''
    try { await this.#session.keepModel({ dae: model.file, textures }, { dae: model.file, textures: model.textureFiles }) } catch (e) {
      console.error('poseform: копия модели не записана:', e)
      problem = `копия модели не записана (${(e as Error).message}). Не удаляйте исходный файл: после закрытия студии модель загрузится из него.`
    }
    return { ...model, problem }
  }

  /** The model of a saved pose: from the copy if that is the one kept, so it is exactly what was on screen. */
  async #bringModel(page: Page, dae: string, textures: Record<string, string>) {
    const kept = await this.#session.keptModel({ dae, textures })
    if (!kept) return void await this.loadModel(page, dae, textures)
    await installModel(page, kept.dae, kept.textures)
    Object.assign(this.sources, { customDae: dae, customTextures: textures })
  }

  /**
   * Puts a saved pose on the model as one step of the history; returns remarks for the agent.
   * A model the user has on screen stays, the way load_state leaves it.
   */
  async putSaved(page: Page, saved: Saved) {
    const notes: string[] = [], custom = SEX.indexOf('custom')
    const now = await content(page), defaults: Content['state'] = await page.evaluate(() => window.__poseform.defaults())
    let available = !!now.model, middle = false
    if (!available && saved.model) {
      const { customDae, customTextures } = saved.sources
      if (basename(customDae) !== saved.model) notes.push(`Модель ${saved.model} загружали в окне, путь к ней неизвестен. Загрузите её через load_model, поза останется.`)
      else try {
        await this.#bringModel(page, customDae, customTextures)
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

  async #restore(page: Page) {
    const last = await this.lastPose()
    if (!last) return { text: '', whole: true }
    Object.assign(this.sources, structuredClone(last.saved.sources), { customDae: '', customTextures: {} }) // the model is set once it is loaded
    const notes = await this.putSaved(page, last.saved)
    const session = await this.#session.load(last.id), photos = this.sources.photoFiles
    // Steps on the user's own model make no sense without it.
    const whole = !!session && !notes.length && (await content(page)).model === last.saved.model
    if (whole) await page.evaluate(s => window.__poseform.resume(s), session)
    const text = [`восстановлена последняя поза, автоснимок ${last.id} (${when(last.saved.at)})${whole ? ', вместе с историей.' : '. История начата заново: history undo ставит позу из примера.'}`, ...notes,
      ...(photos.length && !whole ? [`Для compare_reference и доводки распознайте фото снова, load_reference с transfer: false: ${photos.join(', ')}`] : [])].join('\n')
    return { text, whole }
  }

  async #park(page: Page) {
    const last = await this.lastPose()
    if (!last) return
    const key = ({ state, pose, model }: Content) => JSON.stringify([state, pose, model ?? ''])
    if (key(await content(page)) !== key(last.saved)) return // the last change is not in the snapshots
    await this.#session.save({ snapshot: last.id, ...await page.evaluate(() => window.__poseform.session()) })
  }
}

const browser = new SharedBrowser({
  headless: REMOTE || process.argv.includes('--headless') || process.env.POSEFORM_HEADLESS === '1',
  // A remote server is meant to be small and to fall asleep: one page at a time, and not for long.
  idle: setting('POSEFORM_IDLE_MINUTES', REMOTE ? 3 : 30, 0) * 60_000,
  limit: setting('POSEFORM_MAX_STUDIOS', REMOTE ? 1 : 8, 1),
  wait: setting('POSEFORM_WAIT_SECONDS', REMOTE ? 100 : 0, 0) * 1000,
})
const studios = new Map<string, Studio>()

export const links = new FileLinks(DATA)
export const FILE_LIMIT = setting('POSEFORM_MAX_FILE_MB', 200, 1) * 1e6

/** One case only: some disks do not tell Alice from alice. */
export function studioName(raw: string) {
  const name = raw.toLowerCase()
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) throw new Error('Имя студии: до 40 знаков, латинские буквы, цифры, _ и -; начинается с буквы или цифры')
  return name
}

/** The studio with this name, or the common one. Its page opens with the first tool that needs it. */
export function studio(name = '') {
  const id = name && studioName(name), known = studios.get(id)
  if (known) return known
  const made = new Studio(id, browser)
  studios.set(id, made)
  return made
}

export const closeStudios = async () => { await Promise.all([...studios.values()].map(s => s.app.close())) }

export const getControls = (page: Page): Promise<Control[]> => page.evaluate(() => window.__poseform.controls())

export const json = (value: unknown) => JSON.stringify(value)

export async function apply(page: Page, state: Record<string, number | boolean>, pose?: unknown) {
  await page.evaluate(([s, p, hasPose]) => window.__poseform.apply(s, hasPose ? p : undefined), [state, pose ?? null, pose !== undefined] as const)
}

async function checkTarget(path: string, ext: string, overwrite: boolean) {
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

export async function baked(page: Page): Promise<PoseFile> {
  return JSON.parse(await page.evaluate(() => window.__poseform.exportJson()) as string)
}
