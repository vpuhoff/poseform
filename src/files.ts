// Files that clients hand over and take back: a folder per studio and signed links to it.
// An agent cannot pass megabytes through a tool call, so it gets a link and sends the file with curl.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { MIME } from './model-files.ts'

export const FILES_PATH = '/files'
/** How long a link works, ms. */
export const LINK_LIFE = 15 * 60_000
/** In the address of a file: the studio without a name. Not a possible name. */
const COMMON = '_'

const TYPES: Record<string, string> = { ...MIME, '.json': 'application/json', '.glb': 'model/gltf-binary', '.dae': 'model/vnd.collada+xml' }
export const typeOf = (name: string) => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream'

export function inside(folder: string, file: string) {
  const way = relative(folder, file)
  return way !== '..' && !way.startsWith('..' + sep) && !isAbsolute(way)
}

/** A name such as photo.jpg or regina/Regina.dae in one form; throws if it could lead out of the folder. */
export function fileName(raw: string) {
  const parts = raw.trim().normalize('NFC').split('/')
  if (parts.length > 6 || !parts.every(p => p.length <= 120 && /^[^\\/:*?"<>|\x00-\x1f]+$/.test(p) && !p.startsWith('.') && !/[. ]$/.test(p)))
    throw new Error(`Не подходит имя файла "${raw}". Нужно простое имя, например photo.jpg или regina/Regina.dae`)
  return parts.join('/')
}

export class TooLarge extends Error {}

export class FileStore {
  readonly dir: string
  constructor(dir: string) { this.dir = dir }

  file(name: string) { return join(this.dir, ...fileName(name).split('/')) }

  async size(name: string) {
    const s = await stat(this.file(name)).catch(() => null)
    return s?.isFile() ? s.size : undefined
  }

  /** All files with their sizes, or those of one folder. Names are as the tools take them. */
  async list(folder = ''): Promise<{ name: string; size: number }[]> {
    const entries = await readdir(join(this.dir, folder), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e })
    const found = await Promise.all(entries.filter(e => !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)).map(async e => {
      const name = folder ? `${folder}/${e.name}` : e.name
      return e.isDirectory() ? this.list(name) : [{ name, size: (await stat(join(this.dir, name))).size }]
    }))
    return found.flat()
  }

  /** Through a temporary file: a broken upload leaves the previous file as it was. */
  async put(name: string, data: NodeJS.ReadableStream | Buffer, limit = Infinity) {
    const file = this.file(name), temporary = join(this.dir, `.${randomUUID()}.tmp`)
    let size = 0
    const count = new Transform({ transform(chunk: Buffer, _, done) {
      size += chunk.length
      done(size > limit ? new TooLarge(`Файл больше ${Math.round(limit / 1e6)} МБ`) : null, chunk)
    } })
    await mkdir(dirname(file), { recursive: true })
    try {
      if (Buffer.isBuffer(data)) {
        if ((size = data.length) > limit) throw new TooLarge(`Файл больше ${Math.round(limit / 1e6)} МБ`)
        await writeFile(temporary, data)
      } else await pipeline(data, count, createWriteStream(temporary))
      await rename(temporary, file)
    } catch (e) { await rm(temporary, { force: true }); throw e }
    return size
  }

  async remove(name: string) { await rm(this.file(name), { recursive: true }) }
}

/** Links that work without the token of the server, for one file, one direction and a short time. */
export class FileLinks {
  #file: string
  #key?: Promise<Buffer>

  /** The key is on disk, so links live through a restart: the server may fall asleep before the file is sent. */
  constructor(dir: string) { this.#file = join(dir, 'files.key') }

  async #load() {
    await mkdir(dirname(this.#file), { recursive: true })
    await writeFile(this.#file, randomBytes(32), { flag: 'wx', mode: 0o600 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e })
    const key = await readFile(this.#file)
    if (key.length < 32) throw new Error(`Ключ ссылок повреждён, удалите его: ${this.#file}`)
    return key
  }

  async #sign(method: string, studio: string, name: string, until: number) {
    this.#key ??= this.#load()
    const key = await this.#key.catch(e => { this.#key = undefined; throw e })
    return createHmac('sha256', key).update(JSON.stringify([method, studio, name, until])).digest('base64url')
  }

  /** `base` is the address of the server as the client knows it. */
  async make(base: string, method: 'GET' | 'PUT', studio: string, raw: string) {
    const name = fileName(raw), until = Date.now() + LINK_LIFE
    const path = [studio || COMMON, ...name.split('/')].map(p => encodeURIComponent(p).replaceAll("'", '%27')).join('/') // goes into a quoted shell command
    return `${base.replace(/\/+$/, '')}${FILES_PATH}/${path}?until=${until}&sign=${await this.#sign(method, studio, name, until)}`
  }

  async valid(method: string, studio: string, name: string, query: URLSearchParams) {
    const until = Number(query.get('until')), given = Buffer.from(query.get('sign') ?? '')
    if (!(until > Date.now())) return false
    const right = Buffer.from(await this.#sign(method, studio, name, until))
    return given.length === right.length && timingSafeEqual(given, right)
  }
}

export interface FileServer { links: FileLinks; limit: number; store: (studio: string) => FileStore; studioName: (raw: string) => string }

/** GET and PUT of one file. `trusted` — the request has the token of the server. */
export async function serveFile(req: IncomingMessage, res: ServerResponse, url: URL, trusted: boolean, o: FileServer) {
  const answer = (status: number, body: object) => {
    // What is left of a refused upload is not read.
    if (!req.complete) res.setHeader('connection', 'close')
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }
  const method = req.method ?? ''
  // No POST: a page in the browser of the user could send it without asking.
  if (method !== 'GET' && method !== 'PUT') return answer(405, { error: 'Нужен GET или PUT' })
  let studio = '', name: string
  try {
    const [first, ...rest] = url.pathname.slice(FILES_PATH.length + 1).split('/').map(decodeURIComponent)
    if (first !== COMMON) studio = o.studioName(first)
    if (rest.some(p => p.includes('/'))) throw new Error('Не подходит имя файла')
    name = fileName(rest.join('/'))
  } catch (e) { return answer(400, { error: (e as Error).message }) }
  if (!trusted && !await o.links.valid(method, studio, name, url.searchParams)) return answer(403, { error: 'Ссылка не подходит или устарела. Возьмите новую: upload_file или download_file' })
  const store = o.store(studio)
  if (method === 'GET') {
    const size = await store.size(name)
    if (size === undefined) return answer(404, { error: `Нет файла ${name}` })
    res.writeHead(200, { 'content-type': typeOf(name), 'content-length': size, 'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(name)).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}` })
    return pipeline(createReadStream(store.file(name)), res)
  }
  if (Number(req.headers['content-length']) > o.limit) return answer(413, { error: `Файл больше ${Math.round(o.limit / 1e6)} МБ` })
  try { answer(200, { saved: name, size: await store.put(name, req, o.limit) }) } catch (e) {
    if (e instanceof TooLarge) return answer(413, { error: e.message })
    if (!req.complete) return // the client has gone
    throw e
  }
}
