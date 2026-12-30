// Poses on disk: automatic snapshots of the studio and versions the user has named.
// Every file is also a pose file, so load_state and apply_parts read it.
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { fileSchema } from './pose-file.ts'

const sourcesSchema = z.object({
  customDae: z.string().default(''), customTextures: z.record(z.string(), z.string()).default({}),
  photoFiles: z.array(z.string()).default([]), lastBlend: z.string().default(''),
})
/** Where the things in the studio came from. */
export type Sources = z.infer<typeof sourcesSchema>

const extraSchema = z.object({ at: z.string().default(''), note: z.string().optional(), model: z.string().optional(), sources: sourcesSchema.default(sourcesSchema.parse({})) })

/** What the studio holds: state and pose exactly as the app keeps them, and the name of the user's own model. */
export interface Content { state: Record<string, number | boolean>; pose: any; model?: string; bones?: unknown[]; axes?: string }
export interface Saved extends Content { at: string; note?: string; sources: Sources }
export interface Listed { id: string; saved?: Saved }

/** Automatic snapshots that are kept; the oldest go first. */
export const KEPT = 100

const SNAPSHOT = /^\d{8}-\d{6}-\d{3}$/
const NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,58}[\p{L}\p{N}_-])?$/u
const RESERVED = ['current', 'last']

export function versionName(name: string) {
  const clean = name.trim().normalize('NFC')
  if (!NAME.test(clean)) throw new Error('Имя версии: до 60 знаков, буквы, цифры, пробел, точка, _ и -; начинается с буквы или цифры')
  if (RESERVED.includes(clean.toLowerCase()) || SNAPSHOT.test(clean)) throw new Error(`Имя "${clean}" занято: так обозначаются текущая поза и автоснимки`)
  return clean
}

const stamp = (d: Date) => { const s = d.toISOString().replace(/\D/g, ''); return `${s.slice(0, 8)}-${s.slice(8, 14)}-${s.slice(14, 17)}` }
const timeOf = (id: string) => Date.parse(id.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-(\d{3})$/, '$1-$2-$3T$4:$5:$6.$7Z'))

export class VersionStore {
  #snapshots: string
  #versions: string

  constructor(dir: string) {
    this.#snapshots = join(dir, 'snapshots')
    this.#versions = join(dir, 'versions')
  }

  async #ids(folder: string) {
    const names = await readdir(folder).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e })
    return names.filter(n => n.endsWith('.json')).map(n => n.slice(0, -5).normalize('NFC'))
  }

  /** Newest first. */
  async #snapshotIds() { return (await this.#ids(this.#snapshots)).filter(id => SNAPSHOT.test(id)).sort().reverse() }

  async #read(file: string): Promise<Saved> {
    const raw = JSON.parse(await readFile(file, 'utf8')), parsed = fileSchema.safeParse(raw), extra = extraSchema.safeParse(raw)
    if (!parsed.success || !extra.success) throw new Error(`Файл версии повреждён: ${file}`)
    // The pose as it was written: the schema of foreign files drops what it does not know.
    return { ...extra.data, state: parsed.data.state, pose: raw.pose, bones: parsed.data.bones }
  }

  /** Through a temporary file: a process killed while writing must not leave half a pose. */
  async #write(folder: string, id: string, saved: Saved) {
    await mkdir(folder, { recursive: true })
    const temporary = join(folder, `.${id}.${process.pid}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(saved))
      await rename(temporary, join(folder, id + '.json'))
    } catch (e) { await rm(temporary, { force: true }).catch(() => {}); throw e }
  }

  async addSnapshot(saved: Saved) {
    const ids = await this.#snapshotIds()
    // Always after the newest one, also when the clock has been set back: the order of the ids is the order of the poses.
    let id = stamp(new Date(saved.at))
    if (ids.length && id <= ids[0]) id = stamp(new Date(timeOf(ids[0]) + 1))
    await this.#write(this.#snapshots, id, saved)
    for (const old of [id, ...ids].sort().reverse().slice(KEPT)) await rm(join(this.#snapshots, old + '.json'), { force: true })
    return id
  }

  /** The newest snapshot that can be read. */
  async last(): Promise<{ id: string; saved: Saved } | undefined> {
    for (const id of await this.#snapshotIds()) {
      try { return { id, saved: await this.#read(join(this.#snapshots, id + '.json')) } }
      catch (e) { console.error('poseform:', (e as Error).message) }
    }
  }

  async #list(folder: string, ids: string[]): Promise<Listed[]> {
    return Promise.all(ids.map(async id => ({ id, saved: await this.#read(join(folder, id + '.json')).catch(() => undefined) })))
  }
  async snapshots(limit: number) {
    const ids = await this.#snapshotIds()
    return { total: ids.length, list: await this.#list(this.#snapshots, ids.slice(0, limit)) }
  }
  async versions() {
    return (await this.#list(this.#versions, await this.#ids(this.#versions))).sort((a, b) => (b.saved?.at ?? '').localeCompare(a.saved?.at ?? ''))
  }

  /** A version by its name, a snapshot by its id, or the newest snapshot by "last". */
  async get(ref: string): Promise<{ id: string; saved: Saved }> {
    const id = ref.trim().normalize('NFC')
    if (id === 'last') {
      const last = await this.last()
      if (!last) throw new Error('Автоснимков ещё нет')
      return last
    }
    const snapshot = SNAPSHOT.test(id), file = join(snapshot ? this.#snapshots : this.#versions, (snapshot ? id : versionName(id)) + '.json')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет ${snapshot ? 'автоснимка' : 'версии'} "${id}". Список: list_versions`)
    return { id, saved: await this.#read(file) }
  }

  async saveVersion(name: string, saved: Saved, overwrite: boolean) {
    const id = versionName(name), file = join(this.#versions, id + '.json')
    if (!overwrite && await stat(file).catch(() => null)) throw new Error(`Версия "${id}" уже есть. Для замены передайте overwrite: true`)
    await this.#write(this.#versions, id, saved)
    return { id, file }
  }

  async removeVersion(name: string) {
    const id = versionName(name), file = join(this.#versions, id + '.json')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет версии "${id}". Список: list_versions`)
    await rm(file)
    return id
  }
}

/** Notices changes of the studio and writes a snapshot for each different one. */
export class Autosave {
  #known = ''
  #pending?: Content
  #failed = false
  /** The newest snapshot of this process, also when the disk refused it. */
  last?: { id: string; saved: Saved }

  #store: VersionStore
  #sources: () => Sources

  constructor(store: VersionStore, sources: () => Sources) {
    this.#store = store
    this.#sources = sources
  }

  #key = ({ state, pose, model }: Content) => JSON.stringify([state, pose, model ?? '', this.#sources()])

  /** This is already saved, or is the example the studio starts with. */
  settled(content: Content) { this.#known = this.#key(content); this.#pending = undefined }

  changed(content: Content) { this.#pending = content }

  /** Returns a message when saving has just stopped working. */
  async flush(): Promise<string> {
    const content = this.#pending
    this.#pending = undefined
    if (!content || this.#key(content) === this.#known) return ''
    this.#known = this.#key(content)
    const saved: Saved = { at: new Date().toISOString(), ...content, sources: structuredClone(this.#sources()) }
    this.last = { id: 'не записан', saved }
    try {
      this.last = { id: await this.#store.addSnapshot(saved), saved }
      this.#failed = false
      return ''
    } catch (e) {
      console.error('poseform: автоснимок не записан:', (e as Error).message)
      if (this.#failed) return ''
      this.#failed = true
      return `Внимание: автоснимок позы не записан (${(e as Error).message}). Сохраните позу сами: get_state с path.`
    }
  }
}
