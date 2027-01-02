import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PoseformApp } from '../src/app.ts'
import { createCore } from '../src/core.ts'
import { describeDiff, diffPoses } from '../src/pose-diff.ts'
import { Autosave, KEPT, VersionStore, versionName, type Content, type Saved } from '../src/versions.ts'
import { connect } from './client.ts'

let dir: string
before(async () => { dir = await mkdtemp(join(tmpdir(), 'poseform-versions-')) })
after(() => rm(dir, { recursive: true, force: true }))

const nowhere = { customDae: '', customTextures: {}, photoFiles: [], lastBlend: '' }
const saved = (n: number, at = '2026-01-02T03:04:05.006Z'): Saved => ({ at, state: { body: n }, pose: null, sources: nowhere })

test('the store keeps the newest snapshots and skips a broken one', async () => {
  const data = join(dir, 'store'), store = new VersionStore(data)
  assert.equal(await store.last(), undefined)
  for (let i = 0; i < KEPT + 3; i++) await store.addSnapshot(saved(i)) // all at the same millisecond
  const { total, list } = await store.snapshots(KEPT)
  assert.equal(total, KEPT)
  assert.deepEqual(list.map(l => l.saved!.state.body), Array.from({ length: KEPT }, (_, i) => KEPT + 2 - i))
  await writeFile(join(data, 'snapshots', '20990101-000000-000.json'), '{"state":')
  assert.equal((await store.last())!.saved.state.body, KEPT + 2)
  assert.equal((await readdir(join(data, 'snapshots'))).filter(n => n.endsWith('.tmp')).length, 0)
})

test('version names cannot leave the folder or hide a snapshot', () => {
  for (const bad of ['', '..', '../a', 'a/b', 'a\\b', '.a', 'a.', 'current', 'Last', '20260102-030405-006', 'я'.repeat(61)]) assert.throws(() => versionName(bad), /Имя/, bad)
  assert.equal(versionName(' Танец, 2'.replace(',', '')), 'Танец 2')
})

test('autosave writes only real changes and reports a disk failure once', async () => {
  const store = new VersionStore(join(dir, 'auto')), autosave = new Autosave(store, () => nowhere)
  const pose = (body: number): Content => ({ state: { body }, pose: null })
  autosave.settled(pose(1))
  autosave.changed(pose(1)); await autosave.flush()
  assert.equal((await store.snapshots(9)).total, 0)
  autosave.changed(pose(2)); autosave.changed(pose(3)); await autosave.flush(); await autosave.flush()
  assert.deepEqual((await store.snapshots(9)).list.map(l => l.saved!.state.body), [3])

  const blocked = join(dir, 'blocked'); await writeFile(blocked, '')
  const broken = new Autosave(new VersionStore(blocked), () => nowhere)
  broken.changed(pose(2)); assert.match(await broken.flush(), /автоснимок позы не записан/)
  broken.changed(pose(3)); assert.equal(await broken.flush(), '')
  assert.equal(broken.last!.saved.state.body, 3) // a closed window can still be put back
})

test('the difference names what moved, not everything that hangs on it', async () => {
  const core = await createCore(), file = () => core.file() as any
  core.set({ body: 0, hands: 0, face: 0 }); const rest = file()
  assert.match(describeDiff(diffPoses(rest, rest)), /^Позы совпадают\.$/)
  core.set({ elbow_L_bend: 60 }); const bent = file(), d = diffPoses(rest, bent)
  assert.equal(d.joints[0].name, 'L_Forearm')
  assert.ok(Math.abs(d.joints[0].turned - 60) < 5, String(d.joints[0].turned))
  assert.ok(d.joints.filter(j => j.name !== 'L_Forearm').every(j => j.turned < 1), describeDiff(d))
  assert.match(describeDiff(d), /Регуляторы A → B: elbow_L_bend 0 → 60/)
  assert.ok(d.ends.find(e => e.name === 'L_Hand')!.way.some(v => Math.abs(v) > 5))
  core.set({ elbow_L_bend: 0, jaw__open: 60 })
  assert.match(describeDiff(diffPoses(rest, file())), /Лицо: .*Jaw/)
})

const text = async (s: Awaited<ReturnType<typeof connect>>, name: string, args = {}) => { const r = await s.call(name, args); assert.equal(r.error, false, r.text); return r.text }

test('a restarted server opens with the last pose, model and versions', async () => {
  const data = join(dir, 'restart'), dae = fileURLToPath(new URL('../models/MortimerGoth/MortimerGoth.dae', import.meta.url))
  let s = await connect({ data }), pose: string, head: string
  try {
    await text(s, 'get_pose') // only looking
    assert.match(await text(s, 'list_versions'), /Автоснимков ещё нет/)
    await text(s, 'load_model', { path: dae })
    await text(s, 'set_controls', { values: { arm_L_lift: 40, face: 70 } })
    await text(s, 'save_version', { name: 'Рука вверх', note: 'первая' })
    assert.match((await s.call('save_version', { name: 'Рука вверх' })).text, /уже есть/)
    await text(s, 'set_controls', { values: { arm_L_lift: 10, knee_R_bend: 50 } })
    pose = await text(s, 'get_pose', { fingers: true }); head = (await s.call('render', { views: ['front'] })).image!
    // Looking and comparing leaves no snapshots.
    const list = await text(s, 'list_versions')
    assert.match(list, /Рука вверх — .*Заметка: первая/); assert.match(list, /Автоснимки \(3 из 3\)/); assert.match(list, /arm_L_lift 40 → 10, knee_R_bend 0 → 50/)
  } finally { await s.client.close() }

  s = await connect({ data })
  try {
    const closed = await text(s, 'status')
    assert.match(closed, /с последней позой: автоснимок \d{8}-/)
    assert.match(closed, /Модель: custom \(/); assert.ok(closed.includes(`Модель DAE: ${dae}`), closed); assert.doesNotMatch(closed, /мужская/)
    const first = await text(s, 'get_state')
    assert.match(first, /только что открыта: восстановлена последняя поза/)
    assert.deepEqual(JSON.parse(first.split('Изменено: ')[1]), { sex: 'custom', face: 70, arm_L_lift: 10, knee_R_bend: 50 })
    assert.equal(await text(s, 'get_pose', { fingers: true }), pose)
    assert.equal((await s.call('render', { views: ['front'] })).image, head)
    assert.ok((await text(s, 'status')).includes(`Модель DAE: ${dae}`))
    assert.match(await text(s, 'list_versions'), /3 из 3/) // restoring is not a change

    const compared = await s.call('compare_versions', { a: 'Рука вверх', views: ['front'] })
    assert.equal(compared.error, false, compared.text); assert.ok(compared.image)
    assert.match(compared.text, /L_UpperArm \(плечо\)/); assert.match(compared.text, /R_Calf \(колено\)/); assert.match(compared.text, /arm_L_lift 40 → 10/)
    assert.equal(await text(s, 'get_pose', { fingers: true }), pose)
    assert.equal((await s.call('render', { views: ['front'] })).image, head)

    await text(s, 'load_version', { version: 'Рука вверх' })
    assert.match(await text(s, 'compare_versions', { a: 'Рука вверх' }), /Позы совпадают/)
    await text(s, 'history', { action: 'undo' })
    assert.equal(await text(s, 'get_pose', { fingers: true }), pose)
    await text(s, 'load_state', { path: join(data, 'versions', 'Рука вверх.json') }) // a version is a pose file
    assert.match(await text(s, 'get_state'), /"arm_L_lift":40/)
    await text(s, 'delete_version', { name: 'Рука вверх' })
    assert.match((await s.call('load_version', { version: 'Рука вверх' })).text, /Нет версии/)
  } finally { await s.client.close() }

  // The model file is gone: the pose must come back all the same.
  const newest = (await readdir(join(data, 'snapshots'))).sort().at(-1)!, file = join(data, 'snapshots', newest), raw = JSON.parse(await readFile(file, 'utf8'))
  raw.sources.customDae = join(dir, 'gone', 'MortimerGoth.dae'); await writeFile(file, JSON.stringify(raw))
  s = await connect({ data })
  try {
    const t = await text(s, 'get_state')
    assert.match(t, /не загрузилась/); assert.match(t, /"arm_L_lift":40/)
  } finally { await s.client.close() }
  s = await connect({ data, env: { POSEFORM_RESTORE: '0' } })
  try { assert.match(await text(s, 'get_state'), /поза из примера[^]*Изменено: \{\}/) } finally { await s.client.close() }
})

test('changes in the window are saved, and a closed or reloaded window gets its pose back', async () => {
  const data = join(dir, 'window'); await mkdir(data)
  process.env.POSEFORM_DATA = data; process.env.POSEFORM_HEADLESS = '1'
  const { app, store } = (await import('../src/tools/shared.ts')).studio()
  assert.ok(app instanceof PoseformApp)
  const pick = (value: string) => app.run(page => page.evaluate(v => {
    // As a user would: later than the tool call, with the events of the slider.
    setTimeout(() => { const el = document.getElementById('body') as HTMLInputElement; el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')) }, 100)
  }, value))
  const body = () => app.run(page => page.evaluate(() => window.__poseform.content().state.body))
  try {
    await body(); app.takeNotice()
    await pick('55')
    await new Promise(r => setTimeout(r, 1500))
    assert.equal((await store.last())!.saved.state.body, 55) // no tool was called after it

    await pick('35')
    await new Promise(r => setTimeout(r, 300)) // before the snapshot is written
    const page = await new Promise<any>(ok => { void app.run(async p => ok(p)) })
    await page.close()
    assert.equal(await body(), 35)
    assert.match(app.takeNotice(), /закрыто и открыто заново: восстановлена последняя поза/)

    await app.run(async p => { await p.reload() })
    assert.equal(await body(), 35)
    assert.match(app.takeNotice(), /перезагружена: восстановлена последняя поза/)
  } finally { await app.close() }
})
