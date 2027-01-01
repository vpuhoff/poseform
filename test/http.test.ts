import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const serverPath = fileURLToPath(new URL('../src/server.ts', import.meta.url))
let child: ReturnType<typeof spawn>, url: URL, data: string

before(async () => {
  data = await mkdtemp(join(tmpdir(), 'poseform-data-'))
  child = spawn(process.execPath, [serverPath, '--http', '--port', '0', '--headless'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, POSEFORM_DATA: data } })
  const started = await new Promise<string>((resolve, reject) => {
    let err = ''
    const timer = setTimeout(() => reject(new Error(`HTTP-сервер не стартовал: ${err}`)), 10_000)
    child.stderr!.on('data', chunk => {
      err += chunk
      const found = err.match(/streamable http (http:\/\/\S+)/)
      if (found) { clearTimeout(timer); resolve(found[1]) }
    })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`HTTP-сервер вышел с кодом ${code}: ${err}`)) })
  })
  url = new URL(started)
})

after(async () => {
  if (!child.killed) child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise(r => setTimeout(r, 3000))])
  await rm(data, { recursive: true, force: true })
})

async function connect(studio = '') {
  const client = new Client({ name: 'http-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(studio ? new URL(`/mcp/${studio}`, url) : url))
  return client
}

test('streamable http keeps the studio after a client disconnects', async () => {
  const first = await connect()
  const status = await first.callTool({ name: 'status', arguments: {} })
  assert.match(String((status.content as { text: string }[])[0].text), /Студия ещё не открыта/)
  await first.close()

  const health = await fetch(new URL('/health', url))
  assert.equal(health.status, 200)
  assert.equal(child.exitCode, null)

  const second = await connect()
  const again = await second.callTool({ name: 'status', arguments: {} })
  assert.match(String((again.content as { text: string }[])[0].text), /Студия ещё не открыта/)
  const tools = await second.listTools()
  assert.ok(tools.tools.some(t => t.name === 'render'))
  assert.ok(tools.tools.some(t => t.name === 'docs'))
  const guide = await second.callTool({ name: 'docs', arguments: {} })
  assert.match(String((guide.content as { text: string }[])[0].text), /Как работать с Poseform MCP/)
  await second.close()
})

test('a new connection still knows the model file of the open studio', async () => {
  const dae = fileURLToPath(new URL('../models/MortimerGoth/MortimerGoth.dae', import.meta.url))
  const first = await connect()
  const loaded = await first.callTool({ name: 'load_model', arguments: { path: dae } })
  assert.ok(!loaded.isError, JSON.stringify(loaded.content))
  const status = async (client: Client) => String(((await client.callTool({ name: 'status', arguments: {} })).content as { text: string }[])[0].text)
  const before = await status(first)
  await first.close()

  const second = await connect(), after = await status(second)
  await second.close()
  assert.match(after, /Модель: custom/)
  assert.ok(after.includes(`Модель DAE: ${dae}`), after)
  assert.equal(after, before)
})

test('each address has a studio of its own in one browser', async () => {
  const say = async (client: Client, name: string, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    const text = (r.content as { text: string }[])[0].text
    assert.ok(!r.isError, text)
    return text
  }
  const [alice, bob] = await Promise.all([connect('Alice'), connect('bob')])
  await Promise.all([say(alice, 'set_controls', { values: { arm_L_lift: 40 } }), say(bob, 'set_controls', { values: { knee_R_bend: 50 } })])
  await say(alice, 'save_version', { name: 'моя' })
  assert.match(await say(alice, 'get_state'), /Изменено: \{"arm_L_lift":40\}/)
  assert.match(await say(bob, 'get_state'), /Изменено: \{"knee_R_bend":50\}/)
  assert.match(await say(bob, 'list_versions'), /Именованных версий нет/)
  assert.match(await say(bob, 'status'), /^Студия: bob\.[^]*отменить можно 1/)

  // The same address in another case is the same studio.
  const again = await connect('ALICE')
  assert.match(await say(again, 'get_state'), /"arm_L_lift":40/)
  assert.deepEqual((await readdir(join(data, 'studios'))).sort(), ['alice', 'bob'])
  await Promise.all([alice, bob, again].map(c => c.close()))
})

test('a wrong studio name is refused, and a session stays at its address', async () => {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
  const post = (path: string, body: unknown, more = {}) => fetch(new URL(path, url), { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...more } })
  for (const bad of ['/mcp/..%2Fx', '/mcp/a.b', '/mcp/' + 'a'.repeat(41)]) {
    const r = await post(bad, init)
    assert.equal(r.status, 400, bad); assert.match(await r.text(), /Имя студии/)
  }
  assert.equal((await post('/mcp/a/b', init)).status, 404)
  const mine = await post('/mcp/carol', init), id = mine.headers.get('mcp-session-id')!
  await mine.text()
  const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' }
  assert.equal((await post('/mcp/dave', list, { 'mcp-session-id': id })).status, 404)
  const ok = await post('/mcp/carol', list, { 'mcp-session-id': id })
  assert.equal(ok.status, 200); await ok.text()
})
