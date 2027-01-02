import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PoseformApp } from '../src/app.ts'
import { SharedBrowser } from '../src/browser.ts'
import { connect } from './client.ts'

let dir: string
before(async () => { dir = await mkdtemp(join(tmpdir(), 'poseform-studios-')); process.env.POSEFORM_DATA = join(dir, 'data'); process.env.POSEFORM_HEADLESS = '1' })
after(() => rm(dir, { recursive: true, force: true }))

const browserOf = (app: PoseformApp) => app.run(async page => page.context().browser())

test('a studio closed for idling comes back whole and says nothing', async () => {
  const { app } = (await import('../src/tools/shared.ts')).studio('idle')
  const set = (values: object) => app.run(page => page.evaluate(v => window.__poseform.apply(v), values))
  const seen = () => app.run(page => page.evaluate(() => ({ session: window.__poseform.session(), content: window.__poseform.content(),
    shot: window.__poseform.capture({ views: [{ yaw: 20, pitch: 5, label: '' }], columns: 1, width: 300, height: 450, zoom: 1, grid: true, labels: false, mime: 'image/png' }).data })))
  try {
    await set({ arm_L_lift: 40 }); await set({ knee_R_bend: 50 }); await set({ head__y: 20 })
    await app.run(page => page.evaluate(() => {
      window.__poseform.history(-1, 1) // one step is left to redo
      window.__poseform.resume({ ...window.__poseform.session(), photos: [{ name: 'a.png', mime: 'image/png', data: 'AAAA', size: [2, 2], landmarks: [[0, 0, 0]] }] })
    }))
    const open = await seen(); app.takeNotice()
    assert.equal(open.session.stack.length, 4); assert.equal(open.session.cursor, 2)

    await app.rest()
    assert.equal(app.opened, false); assert.equal(app.resting, true)
    assert.deepEqual(await seen(), open)
    assert.equal(app.takeNotice(), '')
    assert.deepEqual(await app.run(page => page.evaluate(() => { window.__poseform.history(1, 1); return window.__poseform.content().state.head__y })), 20)

    // A call that is already waiting keeps the page.
    const job = set({ arm_L_lift: 10 }), rest = app.rest()
    await job; await rest
    assert.equal(app.resting, true)
    const late = app.rest(), next = set({ arm_L_lift: 15 })
    await late; await next
    assert.equal(app.opened, true)
  } finally { await app.close() }
})

test('the history after a later change is not replaced with an old session', async () => {
  const { app } = (await import('../src/tools/shared.ts')).studio('stale')
  const set = (v: number) => app.run(page => page.evaluate(v => window.__poseform.apply({ arm_L_lift: v }), v))
  try {
    await set(10); await set(20); await app.rest(); await set(30)
    const page = await new Promise<any>(ok => { void app.run(async p => ok(p)) })
    await page.close() // as the user closes a window: nobody asks the page for its history
    assert.deepEqual(await app.run(p => p.evaluate(() => [window.__poseform.content().state.arm_L_lift, window.__poseform.session().stack.length])), [30, 2])
    assert.match(app.takeNotice(), /История начата заново/)
  } finally { await app.close() }
})

test('studios share a browser, an unused one gives its place, a busy one does not', async () => {
  const shared = new SharedBrowser({ headless: true, limit: 2, spare: 0 }), [a, b, c] = [0, 1, 2].map(() => new PoseformApp(shared))
  try {
    assert.equal(await browserOf(a), await browserOf(b))
    await new Promise(r => setTimeout(r, 20))
    await browserOf(c)
    assert.deepEqual([a, b, c].map(s => s.opened), [false, true, true])
    let free = () => {}
    const hold = new Promise<void>(ok => { free = ok }), jobs = [b.run(() => hold), c.run(() => hold)]
    await assert.rejects(browserOf(a), /это предел/)
    free(); await Promise.all(jobs)
    await new Promise(r => setTimeout(r, 20))
    await browserOf(a)
    assert.equal([a, b, c].filter(s => s.opened).length, 2)
  } finally { await Promise.all([a, b, c].map(s => s.close())) }
})

test('with waiting, studios take turns on one place in the order they came', async () => {
  const shared = new SharedBrowser({ headless: true, limit: 1, wait: 30_000 }), studios = [0, 1, 2].map(() => new PoseformApp(shared)), [a, b, c] = studios
  const order: string[] = [], job = (app: PoseformApp, name: string) => app.run(async () => {
    assert.equal(studios.filter(s => s.opened).length <= 1, true)
    order.push(name); await new Promise(r => setTimeout(r, 100))
  })
  try {
    await Promise.all([job(a, 'a1'), job(a, 'a2'), job(b, 'b'), job(c, 'c')])
    assert.deepEqual(order, ['a1', 'a2', 'b', 'c'])
    assert.deepEqual(studios.map(s => s.opened), [false, false, true])
    await job(a, 'a3') // at once after another one: no pause is needed
  } finally { await Promise.all(studios.map(s => s.close())) }
})

test('waiting for a place ends, and the place is not lost', async () => {
  const shared = new SharedBrowser({ headless: true, limit: 1, wait: 300 }), [a, b] = [0, 1].map(() => new PoseformApp(shared))
  let free = () => {}
  const hold = new Promise<void>(ok => { free = ok })
  try {
    await browserOf(a)
    const work = a.run(() => hold)
    await assert.rejects(browserOf(b), /место не освободилось за/)
    free(); await work
    await browserOf(b)
    assert.deepEqual([a.opened, b.opened], [false, true])
  } finally { free(); await Promise.all([a, b].map(s => s.close())) }
})

test('an unused page closes by itself, and the last one takes the browser with it', async () => {
  const shared = new SharedBrowser({ headless: true, idle: 300 }), app = new PoseformApp(shared)
  const browser = (await browserOf(app))!
  await app.run(() => new Promise(r => setTimeout(r, 600))) // work is not idling
  assert.equal(app.opened, true)
  for (let i = 0; i < 50 && browser.isConnected(); i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(app.resting, true); assert.equal(browser.isConnected(), false)
  await app.close()
})

test('the last loaded model is kept on disk and survives the loss of its file', async () => {
  const data = join(dir, 'model-data'), folder = join(dir, 'mine'), source = fileURLToPath(new URL('../models/MortimerGoth', import.meta.url))
  await cp(source, folder, { recursive: true }); await cp(folder, join(dir, 'other'), { recursive: true })
  const view = { views: ['front'], width: 400, height: 600 }
  let s = await connect({ data }), image: string, textures: string
  try {
    await s.call('load_model', { path: join(dir, 'other') })
    const loaded = await s.call('load_model', { path: folder })
    assert.equal(loaded.error, false, loaded.text); textures = loaded.text.match(/Текстуры: .*/)![0]
    assert.match(textures, /diffuse — MortimerGoth_diffuse/)
    await s.call('set_controls', { values: { arm_L_lift: 40 } })
    image = (await s.call('render', view)).image!
    assert.deepEqual((await readdir(data)).sort(), ['model', 'snapshots']) // one copy, no leftovers
  } finally { await s.client.close() }

  await rm(folder, { recursive: true })
  s = await connect({ data })
  try {
    const first = await s.call('render', view)
    assert.match(first.text, /восстановлена последняя поза.*вместе с историей/); assert.doesNotMatch(first.text, /не загрузилась/)
    assert.equal(first.image, image)
    const status = (await s.call('status')).text
    assert.match(status, /Модель: custom \(MortimerGoth\.dae\)/); assert.ok(status.includes(join(folder, 'MortimerGoth.dae'))); assert.match(status, /отменить можно 2/)
    assert.match((await s.call('history', { action: 'undo' })).text, /Шагов выполнено: 1/)
  } finally { await s.client.close() }
})
