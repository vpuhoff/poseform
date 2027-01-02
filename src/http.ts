// Streamable HTTP for a long-lived Poseform process. A -p agent connects and
// disconnects; the studio and the pose stay until this process itself stops.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { FILES_PATH, serveFile, type FileServer } from './files.ts'

export const HTTP_PATH = '/mcp'
export const DEFAULT_HTTP_HOST = '127.0.0.1'
export const DEFAULT_HTTP_PORT = 3847

type Session = { server: McpServer; transport: StreamableHTTPServerTransport; studio: string }

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > 8_000_000) throw new Error('Слишком большой запрос MCP')
    chunks.push(buf)
  }
  if (!chunks.length) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const digest = (s: string) => createHash('sha256').update(s).digest()

function authorized(req: IncomingMessage, token?: string) {
  if (!token) return true
  return timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${token}`))
}

export async function listenHttp(o: {
  host: string
  port: number
  token?: string
  /** Gets the studio from the address: /mcp/<name>, or '' for /mcp. */
  createServer: (studio: string) => McpServer
  /** Checks the name and brings it to one form; throws if it is no name. */
  studioName: (raw: string) => string
  files: Omit<FileServer, 'studioName'>
  /** false: no stream for messages of the server. It has none of its own, and an open connection keeps a sleeping host awake. */
  stream?: boolean
}) {
  const sessions = new Map<string, Session>()

  const drop = (sessionId: string | undefined) => {
    if (sessionId) sessions.delete(sessionId)
  }

  /**
   * A session from before a restart. Many clients do not start a new one by themselves, and a server that
   * falls asleep restarts often. All that matters is in the studio, so the request is served on its own.
   */
  const revived = async (req: IncomingMessage, res: ServerResponse, studio: string) => {
    if (req.method !== 'POST') {
      res.writeHead(req.method === 'DELETE' ? 200 : 405).end()
      return
    }
    const body = await readBody(req), server = o.createServer(studio)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.once('close', () => { void server.close().catch(() => {}) })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  const handleMcp = async (req: IncomingMessage, res: ServerResponse, raw: string) => {
    if (!authorized(req, o.token)) {
      json(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Нужен токен Poseform' }, id: null })
      return
    }
    let studio = ''
    try { if (raw) studio = o.studioName(raw) } catch (e) {
      json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: (e as Error).message }, id: null })
      return
    }
    try {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined
      const session = sessionId ? sessions.get(sessionId) : undefined
      if (session?.studio === studio && !(req.method === 'GET' && o.stream === false)) {
        const body = req.method === 'POST' ? await readBody(req) : undefined
        await session.transport.handleRequest(req, res, body)
        return
      }
      if (req.method === 'GET' && o.stream === false) {
        res.writeHead(405, { allow: 'POST, DELETE' }).end()
        return
      }
      if (sessionId && !session) {
        await revived(req, res, studio)
        return
      }
      if (sessionId) {
        json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Сессия MCP не найдена' }, id: null })
        return
      }
      if (req.method !== 'POST') {
        json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Нужен идентификатор сессии MCP' }, id: null })
        return
      }
      const body = await readBody(req)
      if (!isInitializeRequest(body)) {
        json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Сначала нужен initialize' }, id: null })
        return
      }
      const server = o.createServer(studio)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: id => { sessions.set(id, { server, transport, studio }) },
      })
      transport.onclose = () => drop(transport.sessionId)
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      console.error('poseform http:', e)
      if (!res.headersSent) json(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Внутренняя ошибка MCP' }, id: null })
    }
  }

  const http = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (url.pathname === '/health') {
      json(res, 200, { ok: true, path: HTTP_PATH })
      return
    }
    if (url.pathname.startsWith(FILES_PATH + '/')) {
      serveFile(req, res, url, !!o.token && authorized(req, o.token), { ...o.files, studioName: o.studioName }).catch(e => {
        console.error('poseform files:', e)
        if (!res.headersSent) json(res, 500, { error: 'Файл не передан: ошибка сервера' })
        else res.destroy()
      })
      return
    }
    const [, path, raw = ''] = url.pathname.match(/^(\/[^/]+)(?:\/([^/]*))?$/) ?? []
    if (path !== HTTP_PATH) {
      res.writeHead(404).end()
      return
    }
    void handleMcp(req, res, raw)
  })

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(o.port, o.host, () => resolve())
  })
  const addr = http.address() as AddressInfo
  const url = `http://${o.host}:${addr.port}${HTTP_PATH}`
  console.error(`poseform: streamable http ${url}`)

  return {
    url,
    port: addr.port,
    async close() {
      await Promise.all([...sessions.values()].map(s => s.transport.close().catch(() => {})))
      sessions.clear()
      await new Promise<void>((resolve, reject) => http.close(err => err ? reject(err) : resolve()))
    },
  }
}
