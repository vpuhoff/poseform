// What a closed studio needs besides its last snapshot to open again as if nothing had happened:
// the history, the recognised photos and the model from load_model. Only the latest of each is kept.
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

export interface Session {
  /** The snapshot this belongs to. With another one on top of it the session is out of date. */
  snapshot: string
  /** Steps of the history as the page keeps them, and which one is on the model. */
  stack: string[]
  cursor: number
  /** Photos of the last load_reference with what was recognised on them. */
  photos: unknown[]
}

export interface ModelFiles { dae: string; textures: Record<string, string> }
/** `from` is what load_model was asked for, `files` the copies. */
interface Kept { from: ModelFiles; files: ModelFiles }

const exists = (path: string) => stat(path).then(() => true, () => false)
const same = (a: ModelFiles, b: ModelFiles) => {
  const key = ({ dae, textures }: ModelFiles) => JSON.stringify([dae, Object.entries(textures).sort()])
  return key(a) === key(b)
}

export class SessionStore {
  #dir: string
  #file: string
  #model: string

  constructor(dir: string) {
    this.#dir = dir
    this.#file = join(dir, 'session.json')
    this.#model = join(dir, 'model')
  }

  async save(session: Session) {
    await mkdir(this.#dir, { recursive: true })
    const temporary = `${this.#file}.${process.pid}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(session))
      await rename(temporary, this.#file)
    } catch (e) { await rm(temporary, { force: true }); throw e }
  }

  /** The session that goes with this snapshot, if there is one. A broken file is no session. */
  async load(snapshot: string): Promise<Session | undefined> {
    try {
      const s = JSON.parse(await readFile(this.#file, 'utf8')) as Session
      return s.snapshot === snapshot && Array.isArray(s.stack) && typeof s.stack[s.cursor] === 'string' && Array.isArray(s.photos) ? s : undefined
    } catch { return undefined }
  }

  /** Copies the model that has just been loaded in place of the previous one. `used` are all its files, also those found beside the .dae. */
  async keepModel(from: ModelFiles, used: ModelFiles) {
    const fresh = `${this.#model}.${process.pid}.tmp`
    await rm(fresh, { recursive: true, force: true })
    try {
      // Textures keep their names, and a folder each: two of them may be called alike.
      const names: ModelFiles = { dae: basename(used.dae), textures: Object.fromEntries(Object.entries(used.textures).map(([role, p]) => [role, join(role, basename(p))])) }
      await mkdir(fresh, { recursive: true })
      await copyFile(used.dae, join(fresh, names.dae))
      for (const [role, path] of Object.entries(used.textures)) {
        await mkdir(join(fresh, role))
        await copyFile(path, join(fresh, names.textures[role]))
      }
      await writeFile(join(fresh, 'model.json'), JSON.stringify({ from, files: names } satisfies Kept))
      await rm(this.#model, { recursive: true, force: true })
      await rename(fresh, this.#model)
    } catch (e) { await rm(fresh, { recursive: true, force: true }); throw e }
  }

  /** The copies of this model; nothing if another one was loaded after it. */
  async keptModel(from: ModelFiles): Promise<ModelFiles | undefined> {
    try {
      const kept = JSON.parse(await readFile(join(this.#model, 'model.json'), 'utf8')) as Kept
      if (!same(kept.from, from)) return undefined
      const files = { dae: join(this.#model, kept.files.dae), textures: Object.fromEntries(Object.entries(kept.files.textures).map(([role, p]) => [role, join(this.#model, p)])) }
      return (await Promise.all([files.dae, ...Object.values(files.textures)].map(exists))).every(Boolean) ? files : undefined
    } catch { return undefined }
  }
}
