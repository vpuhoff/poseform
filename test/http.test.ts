import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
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

async function connect() {
  const client = new Client({ name: 'http-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(url))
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
