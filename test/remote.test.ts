import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { fileName, FileLinks, FileStore } from '../src/files.ts'

// A server on "another machine": it is told apart from the client only by its settings.
const SERVER = fileURLToPath(new URL('../src/server.ts', import.meta.url)), MODEL = fileURLToPath(new URL('../models/MortimerGoth', import.meta.url))
const TOKEN = 'test-token', run = promisify(execFile)
let dir: string, data: string, port: number, child: ChildProcess

const environment = (more = {}) => ({ ...process.env, POSEFORM_DATA: data, POSEFORM_REMOTE: '1', POSEFORM_MCP_TOKEN: TOKEN, POSEFORM_MAX_FILE_MB: '8', ...more })
async function start() {
  child = spawn(process.execPath, [SERVER, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'], env: environment() })
  let err = ''
  await new Promise<void>((resolve, reject) => {
    child.stderr!.on('data', chunk => { err += chunk; if (/streamable http/.test(err)) resolve() })
    child.once('exit', () => reject(new Error(err)))
  })
}
async function stop() {
  const gone = once(child, 'exit')
  child.kill('SIGTERM')
  await gone
}
async function connect(studio = '') {
  const client = new Client({ name: 'remote-test', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${studio && '/' + studio}`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } })
  await client.connect(transport)
  const call = async (name: string, args = {}) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 170_000 }), content = r.content as any[]
    return { error: !!r.isError, text: content[0].text as string, more: content.slice(1) }
  }
  const ok = async (name: string, args = {}) => { const r = await call(name, args); assert.equal(r.error, false, r.text); return r }
  return { client, call, ok }
}
const linkOf = (text: string) => text.match(/'(http[^']+)'/)![1]

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'poseform-remote-')); data = join(dir, 'data')
  // The port stays the same over a restart, as the address of a sleeping server does.
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening'); port = (probe.address() as { port: number }).port
  await new Promise(r => probe.close(r))
  await start()
})
after(async () => { await stop(); await rm(dir, { recursive: true, force: true }) })

test('file names cannot lead out of the folder', () => {
  for (const good of ['photo.jpg', 'regina/Regina George.dae', 'фото 1.png']) assert.equal(fileName(good), good)
  for (const bad of ['', '..', '../a', 'a/../b', '/etc/passwd', 'a//b', '.hidden', 'a/.b', 'C:\\a', 'a\\..\\b', 'a\0b', 'a.', 'a\nb', 'x'.repeat(121)]) assert.throws(() => fileName(bad), /Не подходит имя/, bad)
})

test('a broken or too large upload leaves the previous file', async () => {
  const store = new FileStore(join(dir, 'store'))
  await store.put('a/b.bin', Buffer.from('old'))
  await assert.rejects(store.put('a/b.bin', (async function* () { yield Buffer.alloc(8); throw new Error('обрыв') })() as any), /обрыв/)
  await assert.rejects(store.put('a/b.bin', (async function* () { yield Buffer.alloc(8); yield Buffer.alloc(8) })() as any, 10), /больше/)
  assert.equal(await readFile(store.file('a/b.bin'), 'utf8'), 'old')
  assert.deepEqual(await readdir(store.dir), ['a'])
})

test('a link is good for one file, one direction and one studio, also after a restart', async () => {
  const where = join(dir, 'links'), link = new URL(await new FileLinks(where).make('http://h', 'PUT', 'bob', "it's.jpg"))
  assert.doesNotMatch(link.href, /'/)
  const again = new FileLinks(where), q = link.searchParams
  assert.equal(await again.valid('PUT', 'bob', "it's.jpg", q), true)
  for (const [m, s, n] of [['GET', 'bob', "it's.jpg"], ['PUT', '', "it's.jpg"], ['PUT', 'bob', 'b.jpg']]) assert.equal(await again.valid(m, s, n, q), false)
  assert.equal(await again.valid('PUT', 'bob', "it's.jpg", new URLSearchParams({ until: String(Number(q.get('until')) + 1), sign: q.get('sign')! })), false)
  assert.equal(await again.valid('PUT', 'bob', "it's.jpg", new URLSearchParams({ until: '1', sign: q.get('sign')! })), false)
})

test('a remote server does not start without a token', async () => {
  await assert.rejects(run(process.execPath, [SERVER, '--port', '0'], { env: environment({ POSEFORM_MCP_TOKEN: '' }), timeout: 20_000 }), /POSEFORM_MCP_TOKEN/)
})

test('the tools see only the files of the studio', async () => {
  const { client, call, ok } = await connect('files'), outside = join(dir, 'outside.json')
  await writeFile(outside, '{}')
  try {
    for (const [name, args] of [['load_state', { path: outside }], ['load_state', { path: '../../../outside.json' }], ['load_reference', { path: '/etc/hostname' }], ['load_model', { path: dir }], ['inspect_package', { path: outside }],
      ['get_state', { path: join(dir, 'x.json') }], ['get_state', { path: '../x.json' }], ['export', { format: 'json', path: join(MODEL, 'x.json') }], ['export_mod', { path: join(dir, 'kit') }], ['flip_pose', { path: join(dir, 'x.blend'), overwrite: true }]] as const) {
      const r = await call(name, args)
      assert.ok(r.error && /видит только файлы своей студии/.test(r.text), `${name}: ${r.text}`)
    }
    const missing = await call('load_reference', { path: 'photo.jpg' })
    assert.ok(missing.error); assert.match(missing.text, /нет файла photo\.jpg.*upload_file/)
    assert.ok((await call('download_file', { path: '../../files.key' })).error)

    await ok('get_state', { path: 'pose.json' })
    assert.match((await ok('list_files')).text, /^pose\.json \(/)
    const inline = await ok('download_file', { path: 'pose.json', inline: true })
    assert.ok(JSON.parse(inline.more[0].text).bones.length)
    await ok('upload_file', { path: 'copy.json', content: inline.more[0].text })
    assert.ok((await call('upload_file', { path: 'copy.json', content: '{}' })).error)
    await ok('load_state', { path: 'copy.json' })
    await ok('delete_file', { path: 'copy.json' })
    assert.ok((await call('load_state', { path: 'copy.json' })).error)
    assert.deepEqual((await readdir(dir)).filter(n => /^(x\.|kit)/.test(n)), [])
  } finally { await client.close() }
})

test('files go through the links, nothing goes without them', async () => {
  const { client, ok } = await connect('links')
  try {
    const put = linkOf((await ok('upload_file', { path: 'a b.bin' })).text), bytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 256))
    const send = (url: string, body: BodyInit, more: RequestInit = {}) => fetch(url, { method: 'PUT', body, ...more })
    assert.equal((await send(put, bytes)).status, 200)
    assert.equal((await send(put.replace('a%20b', 'c'), bytes)).status, 403)
    assert.equal((await fetch(put)).status, 403)
    const bare = put.split('?')[0]
    assert.equal((await send(bare, bytes)).status, 403)
    assert.equal((await send(bare, bytes, { method: 'POST' })).status, 405)
    const auth = { headers: { authorization: `Bearer ${TOKEN}` } }
    assert.deepEqual(Buffer.from(await (await fetch(bare, auth)).arrayBuffer()), bytes)
    for (const bad of ['/files/_/..%2f..%2ffiles.key', '/files/..%2f/x', '/files/_/', '/files/_/%ff']) assert.equal((await fetch(new URL(bad, bare), auth)).status, 400, bad)
    const back = await fetch(linkOf((await ok('download_file', { path: 'a b.bin' })).text.split('-o')[1].replace(/^ '[^']+'/, '')))
    assert.deepEqual(Buffer.from(await back.arrayBuffer()), bytes)
    assert.match(back.headers.get('content-disposition')!, /^attachment/)
    // curl waits for the answer, fetch may see a broken connection first.
    const big = join(dir, 'big'); await writeFile(big, Buffer.alloc(9_000_000))
    assert.match((await run('curl', ['-sS', '-T', big, put])).stdout, /больше 8 МБ/)
    assert.equal((await fetch(bare, auth)).headers.get('content-length'), '5000')
  } finally { await client.close() }
})

test('a model sent over the link, clients in turn on one page, and a client that outlives the server', async () => {
  const alice = await connect('alice'), bob = await connect('bob')
  for (const file of ['MortimerGoth.dae', 'MortimerGoth_diffuse.webp', 'MortimerGoth_normal.webp', 'MortimerGoth_specular.png']) {
    const { text } = await alice.ok('upload_file', { path: `m/${file}` })
    const command = text.split('\n').find(l => l.startsWith('curl'))!.replace('ФАЙЛ', join(MODEL, file))
    await run('sh', ['-c', command])
  }
  const loaded = await alice.ok('load_model', { path: 'm' })
  assert.match(loaded.text, /diffuse — MortimerGoth_diffuse\.webp, normal/)
  await alice.ok('load_reference', { path: 'no.jpg' }).then(() => assert.fail(), () => {})

  // One page for both: nobody is refused, everyone finds their own pose.
  await Promise.all([1, 2].flatMap(i => [alice.ok('set_controls', { values: { arm_L_lift: 20 * i } }), bob.ok('set_controls', { values: { knee_R_bend: 10 * i } })]))
  const view = { views: ['front'], width: 300, height: 450 }
  const shot = (await alice.ok('render', view)).more[0].data
  assert.match((await bob.ok('get_state')).text, /Изменено: \{"knee_R_bend":20\}/)
  assert.match((await alice.ok('get_state')).text, /"arm_L_lift":40/)

  await stop(); await start()
  const again = await alice.ok('render', view) // the same session: the client knows nothing of the restart
  assert.match(again.text, /восстановлена последняя поза.*вместе с историей/)
  assert.equal(again.more[0].data, shot)
  assert.match((await bob.ok('get_state')).text, /"knee_R_bend":20/)
  await alice.client.close(); await bob.client.close()
})
