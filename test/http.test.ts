import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const serverPath = fileURLToPath(new URL('../src/server.ts', import.meta.url))
let child: ReturnType<typeof spawn>, url: URL

before(async () => {
  child = spawn(process.execPath, [serverPath, '--http', '--port', '0', '--headless'], { stdio: ['ignore', 'ignore', 'pipe'] })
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
