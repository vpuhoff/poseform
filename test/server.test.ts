import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'
import { PoseformApp } from '../src/app.ts'
import { SharedBrowser } from '../src/browser.ts'
import { connect } from './client.ts'
import { box, png } from './dae.ts'

let s: Awaited<ReturnType<typeof connect>>, dir: string
before(async () => { s = await connect(); dir = await mkdtemp(join(tmpdir(), 'poseform-')) })
after(async () => { await s.client.close(); await rm(dir, { recursive: true }) })
const ok = async (name: string, args = {}) => { const r = await s.call(name, args); assert.equal(r.error, false, r.text); return r }
const fails = async (name: string, args: object, match: RegExp) => { const r = await s.call(name, args as any); assert.equal(r.error, true, r.text); assert.match(r.text, match) }
const state = async () => JSON.parse((await ok('get_state')).text.replace('Изменено: ', ''))

test('docs returns the guide without opening the studio', async () => {
  const guide = (await ok('docs')).text
  assert.match(guide, /Как работать с Poseform MCP/)
  assert.match((await ok('docs', { topic: 'agents' })).text, /Как работать с позой/)
  assert.match((await ok('docs', { topic: 'readme' })).text, /Подключение MCP/)
  assert.match((await ok('docs', { topic: 'sims4' })).text, /Pose Player/)
  const listed = await s.client.listResources()
  assert.deepEqual(listed.resources.map(r => r.uri).sort(), ['poseform://docs/agents', 'poseform://docs/guide', 'poseform://docs/readme', 'poseform://docs/sims4'])
  const resource = await s.client.readResource({ uri: 'poseform://docs/guide' })
  assert.match(String(resource.contents[0] && 'text' in resource.contents[0] ? resource.contents[0].text : ''), /Как работать с Poseform MCP/)
  assert.match((await ok('status')).text, /ещё не открыта/)
})

test('a fresh server says that the pose is only the example', async () => {
  assert.match((await ok('status')).text, /ещё не открыта/)
  assert.match((await ok('reset_controls')).text, /только что открыта[^]*Ручных правок не было\. Базовая поза: пример/)
  assert.doesNotMatch((await ok('status')).text, /только что открыта/)
})

test('every slider can be set to both ends', async () => {
  const list = (await ok('list_controls')).text
  const found = [...list.matchAll(/^(\S+): .*?, (-?\d+)\.\.(-?\d+)/gm)].map(m => ({ id: m[1].replace('{L|R|both}', 'both'), min: +m[2], max: +m[3] }))
  const ids = found.flatMap(f => f.id.includes('_both_') ? [f.id, f.id] : [f.id])
  assert.equal(ids.length, 219) // 216 body-part controls + body, hands, face
  for (const end of ['min', 'max'] as const) await ok('set_controls', { values: Object.fromEntries(found.map(f => [f.id, f[end]])) })
  await ok('reset_controls', { include_general: true })
  assert.deepEqual(await state(), {})
})

test('invalid changes are atomic', async () => {
  await fails('set_controls', { values: { arm_L_lift: 20, arm_L_nope: 1 } }, /arm_L_nope: нет такого/)
  await fails('set_controls', { values: { arm_L_lift: 20, elbow_L_bend: 999 } }, /вне диапазона/)
  await fails('set_controls', { values: { constructor: 1 } }, /нет такого/)
  assert.deepEqual(await state(), {})
})

test('both sides, relative, reset one side, history', async () => {
  await ok('set_controls', { values: { arm_both_lift: 30, sex: 'male' } })
  await ok('set_controls', { values: { arm_L_lift: -10 }, relative: true })
  assert.deepEqual(await state(), { sex: 'male', arm_L_lift: 20, arm_R_lift: 30 })
  await ok('reset_controls', { region: 'arm', side: 'L' })
  assert.deepEqual(await state(), { sex: 'male', arm_R_lift: 30 })
  await ok('history', { action: 'undo', steps: 3 })
  assert.deepEqual(await state(), {})
  await ok('history', { action: 'redo', steps: 3 })
  assert.deepEqual(await state(), { sex: 'male', arm_R_lift: 30 })
  await ok('history', { action: 'undo', steps: 3 })
})

test('render is repeatable, differs by angle and does not change state', async () => {
  const a = await ok('render', { views: ['front'] }), b = await ok('render', { views: ['front'] }), c = await ok('render', { views: ['back'], skeleton: true })
  assert.equal(a.image, b.image)
  assert.notEqual(a.image, c.image)
  assert.deepEqual(await state(), {})
  await fails('render', { focus: { region: 'tail' } }, /Нет части тела/)
  const pose = (await ok('get_pose')).text, cas = await ok('render', { views: ['front'], cas: true })
  assert.match(cas.text, /CAS/)
  assert.notEqual(cas.image, a.image)
  assert.equal((await ok('get_pose')).text, pose)
  assert.equal((await ok('render', { views: ['front'] })).image, a.image)
})

test('save, load, export, overwrite protection', async () => {
  const pose = join(dir, 'pose.json')
  await ok('set_controls', { values: { knee_R_bend: 70 } })
  await ok('get_state', { path: pose })
  await fails('get_state', { path: pose }, /уже есть/)
  await ok('reset_controls')
  await ok('load_state', { path: pose })
  assert.deepEqual(await state(), { knee_R_bend: 70 })
  await writeFile(join(dir, 'bad.json'), '{"state":{"body":5000},"pose":null}')
  await fails('load_state', { path: join(dir, 'bad.json') }, /вне диапазона/)
  assert.deepEqual(await state(), { knee_R_bend: 70 })
  await ok('export', { format: 'glb', path: join(dir, 'a.glb') })
  const glb = await readFile(join(dir, 'a.glb'))
  assert.equal(glb.toString('latin1', 0, 4), 'glTF'); assert.equal(glb.readUInt32LE(8), glb.length)
  await ok('export', { format: 'png', path: join(dir, 'a.png') })
  const png = await readFile(join(dir, 'a.png'))
  assert.equal(png.readUInt32BE(16), 1536); assert.equal(png.readUInt32BE(20), 2048)
  await fails('export', { format: 'png', path: join(dir, 'a.txt') }, /\.png/)
})

test('status names the model and where the pose comes from, also after undo', async () => {
  const pose = join(dir, 'status.json')
  await ok('reset_controls', { include_general: true })
  const base = async () => (await ok('status')).text.split('\n')[1], first = await base() // the file an earlier test loaded
  assert.match((await ok('status')).text, /Модель: female \(встроенная\)/); assert.match(first, /^Базовая поза: файл pose\.json/)
  assert.equal((await ok('reset_controls')).text, `Ручных правок не было. ${first}`)
  await ok('set_controls', { values: { sex: 'male', arm_L_lift: 5 } })
  await ok('get_state', { path: pose }); await ok('load_state', { path: pose })
  const s = (await ok('status')).text
  assert.match(s, /Модель: male \(MortimerGoth\.dae\)/); assert.match(s, /файл status\.json/); assert.match(s, /Ручных правок: 1/)
  assert.match(s, /Модель DAE: .*MortimerGoth\.dae/)
  await ok('history', { action: 'undo' })
  assert.equal(await base(), first)
  await ok('reset_controls'); await ok('set_controls', { values: { sex: 'female' } })
})

test('get_pose: finished angles, and effects that come true', async () => {
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0 } }) // the model at rest
  const at = (t: string, bone: string) => t.match(new RegExp(`^${bone} .*?\\((-?\\d+), (-?\\d+), (-?\\d+)\\)`, 'm'))!.slice(1).map(Number)
  const rest = (await ok('get_pose')).text
  assert.match(rest, /^Head \(голова\).*азимут 0°, наклон 0°, завал вбок 0°$/m); assert.match(rest, /^R_Calf .*колено согнут на \d°/m)
  const before = await state(), line = (await ok('get_pose', { effects: { region: 'arm', side: 'L' } })).text.split('\n').find(l => l.startsWith('arm_L_forward'))!
  assert.deepEqual(await state(), before)
  await ok('set_controls', { values: { arm_L_forward: 10, knee_R_bend: 90 } })
  const moved = (await ok('get_pose')).text, forward = at(moved, 'L_Hand')[2] - at(rest, 'L_Hand')[2]
  assert.ok(Math.abs(forward - Number(line.match(/вперёд ([\d.]+)/)![1])) < 1.5, `${forward} / ${line}`)
  assert.match(moved, /^R_Calf .*колено согнут на (8|9)\d°/m)
  assert.match((await ok('get_pose', { fingers: true })).text, /^L_Index: /m)
  await fails('get_pose', { effects: { region: 'mouth' } }, /region/)
  await ok('reset_controls', { include_general: true })
})

test('export: many views at once, background, nothing written on a clash', async () => {
  const size = { width: 160, height: 200 }
  await fails('export', { format: 'png', path: join(dir, 'same.png'), views: ['front', 'back'], ...size }, /один файл/)
  await writeFile(join(dir, 'v_90.png'), 'mine')
  await fails('export', { format: 'png', path: join(dir, 'v_{yaw}.png'), views: [{ yaw: 45 }, { yaw: 90 }], ...size }, /уже есть/)
  await assert.rejects(readFile(join(dir, 'v_45.png')))
  assert.match((await ok('export', { format: 'png', path: join(dir, 'w_{n}_{view}.png'), views: ['front', { yaw: 90 }], background: '#808080', ...size })).text, /файлов: 2/)
  await readFile(join(dir, 'w_2_yaw90_pitch1.5.png'))
  // Colour type 6 is RGBA; the corner pixel tells a filled background from a transparent one.
  const solid = await readFile(join(dir, 'w_1_front.png'))
  await ok('export', { format: 'png', path: join(dir, 'clear.png'), ...size })
  assert.notEqual(solid.toString('base64'), (await readFile(join(dir, 'clear.png'))).toString('base64'))
  await fails('export', { format: 'json', path: join(dir, 'z.json'), views: ['front'] }, /только для png/)
})

test('check_contact measures whether each sole meets the floor', async () => {
  await ok('reset_controls', { include_general: true })
  assert.match((await ok('check_contact')).text, /R: не касается[^]*Лодыжка R на .*нужны колено или таз/) // the example stands on the left leg
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0 } })
  const pose = (await ok('get_pose')).text, planted = (await ok('check_contact')).text
  assert.match(planted, /L: касается, опора подошва/)
  assert.match(planted, /R: касается, опора подошва/)
  assert.match(planted, /Обе стопы касаются пола/)
  assert.equal((await ok('get_pose')).text, pose)
  await ok('set_controls', { values: { thigh_L_lift: 45 } })
  const lifted = (await ok('check_contact')).text
  assert.match(lifted, /L: не касается, стопа в воздухе/)
  assert.match(lifted, /R: касается/)
  assert.match(lifted, /Пол держит стопа R/)
  assert.match((await ok('check_contact', { side: 'L' })).text, /L: не касается/)
  assert.doesNotMatch((await ok('check_contact', { side: 'L' })).text, /^R:/m)
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0, foot_L_flex: -50 } })
  assert.match((await ok('check_contact')).text, /L: касается, опора носок/)
  await ok('reset_controls', { include_general: true })
})

test('sit_on_floor seats a hovering figure in one step of history', async () => {
  await ok('reset_controls', { include_general: true })
  await fails('sit_on_floor', {}, /не похожа на сидящую/)
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0, thigh_both_lift: 125, knee_both_bend: 95 } })
  const start = await state()
  assert.match((await ok('check_contact')).text, /сиденье висит в \d+\.\d см над полом/)
  assert.match((await ok('sit_on_floor')).text, /^До пола, см: таз \d+\.\d → 0\.\d/)
  assert.match((await ok('check_contact')).text, /Обе стопы касаются пола[^]*Таз: сидит на полу/)
  await ok('history', { action: 'undo' }); assert.deepEqual(await state(), start)
  await ok('reset_controls', { include_general: true })
})

test('check_pose finds broken and twisted joints and changes nothing', async () => {
  await ok('reset_controls', { include_general: true })
  assert.match((await ok('check_pose')).text, /^Сломанных и перекрученных суставов нет/) // the example
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0 } })
  assert.match((await ok('check_pose')).text, /^Сломанных и перекрученных суставов нет/)
  // Natural bends, also large ones, are fine.
  await ok('set_controls', { values: { elbow_both_bend: 120, knee_both_bend: 100, thigh_both_lift: 90, palm_both_curl: 80 } })
  assert.match((await ok('check_pose')).text, /^Сломанных и перекрученных суставов нет/)
  await ok('reset_controls')
  const cases: [string, number, RegExp][] = [
    ['knee_L_bend', -40, /L_Calf \(колено\): выгнут в обратную сторону -\d+°/], ['knee_R_side', 30, /R_Calf \(колено\): сгиб вбок/], ['elbow_R_bend', -50, /R_Forearm \(локоть\): выгнут в обратную/],
    ['palm_L_twist', 120, /L_Hand \(запястье\): скрутка вокруг кости/], ['Index_R_middle', -70, /R_Index1 \(средний сустав пальца\): выгнут в обратную/], ['head__y', 100, /Head \(голова\): скрутка вокруг кости/],
  ]
  for (const [id, value, expected] of cases) {
    await ok('set_controls', { values: { [id]: value } })
    const before = (await ok('get_pose', { fingers: true })).text, { text } = await ok('check_pose')
    assert.match(text, /^Сломано \(1\):/, `${id}: ${text}`); assert.match(text, expected)
    assert.equal((await ok('get_pose', { fingers: true })).text, before); assert.deepEqual(await state(), { body: 0, hands: 0, face: 0, [id]: value })
    // The advice must work when it is followed.
    const [, fix, to] = text.match(/Вернёт в норму (\w+): (-?\d+)/)!
    assert.equal(fix, id)
    await ok('set_controls', { values: { [fix]: Number(to) } })
    assert.match((await ok('check_pose')).text, /^Сломанных и перекрученных суставов нет/, id)
    await ok('reset_controls')
  }
  // Both sides are measured alike.
  await ok('set_controls', { values: { knee_both_side: 30, palm_both_twist: 100 } })
  const angles = [...(await ok('check_pose')).text.matchAll(/^([LR])_(Calf|Hand) .*? (-?\d+)°, норма/gm)].map(m => [m[2], m[1], Math.abs(+m[3])])
  assert.equal(angles.length, 4)
  for (const bone of ['Calf', 'Hand']) { const [a, b] = angles.filter(x => x[0] === bone).map(x => x[2] as number); assert.ok(Math.abs(a - b) <= 2, `${bone}: ${a} ${b}`) }
  await ok('reset_controls', { include_general: true })
})

test('check_pose finds distortions of the face', async () => {
  await ok('reset_controls', { include_general: true })
  const clean = { body: 0, hands: 0, face: 0 }, face = async () => (await ok('check_pose', { part: 'face' })).text
  await ok('set_controls', { values: clean })
  // Strong but possible expressions are fine.
  for (const values of [{ jaw__open: 100, mouth__smile: 100 }, { eye_both_close: 100, eye_both_squint: 100 }, { look__horizontal: 44, brow_both_lift: 100, brow_both_knit: 100 },
    { mouth__upper: 60, mouth__lower: 60, mouth__width: 60, brow_both_inner: -60, brow_both_outer: 40 }]) {
    await ok('set_controls', { values })
    assert.match(await face(), /^Искажений лица нет/, JSON.stringify(values))
    await ok('reset_controls')
  }
  const cases: [Record<string, number>, RegExp][] = [
    [{ jaw__open: -50 }, /^Сломано \(1\):\nJaw \(челюсть\): вдавлена вверх -13°/],
    [{ look__horizontal: 44, eye_L_horizontal: 30, eye_R_horizontal: -30 }, /L_Eye \(глаз\): взгляд к левому боку модели 74°/],
    [{ eye_both_horizontal: 15 }, /глаза расходятся в стороны 30°/], [{ eye_R_vertical: 30 }, /глаза смотрят на разную высоту/],
    [{ eye_R_close: 100, eye_R_upper: 24 }, /R_UpLid \(верхнее веко\): закрыто сверх предела/],
    [{ brow_L_inner: 100, brow_L_middle: -100, brow_L_outer: 100 }, /L_MidBrow \(бровь\): излом брови/],
    [{ mouth__upper: 100, mouth__lower: 100 }, /^На границе нормы \(1\)[^]*губы разведены без челюсти 15 мм/],
    [{ mouth__upper: -100, mouth__lower: -100 }, /губы вдавлены друг в друга/],
    [{ mouth__width: 100, corner_R_width: 100 }, /R_Mouth \(уголок рта\): сдвиг наружу 19 мм/],
    [{ neck__y: 55, head__y: 50 }, /Head \(голова вместе с шеей\): скрутка вокруг кости 105°/],
  ]
  for (const [values, expected] of cases) {
    await ok('set_controls', { values })
    const before = await state(), text = await face()
    assert.match(text, expected); assert.deepEqual(await state(), before)
    const [, fix, to] = text.match(/Вернёт в норму (\w+): (-?\d+)/)!
    assert.ok(fix in values || fix.replace(/_[LR]_/, '_both_') in values, text)
    await ok('set_controls', { values: { [fix]: Number(to) } })
    assert.match(await face(), /^Искажений лица нет/, text)
    await ok('reset_controls')
  }
  // The parts can be checked apart; the camera for the face follows the head.
  await ok('set_controls', { values: { knee_L_bend: -40, jaw__open: -50, root__y: -130 } })
  assert.match((await ok('check_pose')).text, /^Сломано \(2\)/)
  assert.doesNotMatch((await ok('check_pose', { part: 'body' })).text, /Jaw/)
  const only = await face()
  assert.doesNotMatch(only, /Calf/); assert.match(only, /yaw: -130, pitch: 0/)
  await ok('reset_controls')

  // Distortions written in the bones of a file.
  const path = join(dir, 'face-bones.json')
  await ok('get_state', { path })
  const file = JSON.parse(await readFile(path, 'utf8')), bone = (n: string) => file.bones.find((b: any) => b.name === n)
  const load = async () => {
    file.pose = { bones: Object.fromEntries(file.bones.map((b: any) => [b.name, b.rotation])) }
    await writeFile(path, JSON.stringify(file)); await ok('load_state', { path })
    return face()
  }
  file.state.face = file.state.body = 100
  const half = 20 * Math.PI / 360
  bone('L_UpLid').rotation = [0, Math.sin(half), 0, Math.cos(half)]
  bone('R_Cheek').offset[0] -= .03
  const text = await load()
  assert.match(text, /L_UpLid \(верхнее веко\): поворот мимо оси века 20°.*apply_parts/)
  assert.match(text, /R_Cheek \(щека\): сдвиг наружу 30 мм.*уменьшить face/)
  for (const n of ['L_Cheek', 'L_Squint', 'R_Squint', 'UpLip', 'LoLip', 'L_Mouth']) bone(n).offset[0] += .05
  assert.match(await load(), /Много костей лица сдвинуто сразу/)
  await ok('history', { action: 'undo' }); await ok('history', { action: 'undo' })
  await ok('reset_controls', { include_general: true })
})

test('check_intersections sees a hand inside the body', async () => {
  await ok('reset_controls', { include_general: true }); await ok('set_controls', { values: { body: 0, hands: 0, face: 0 } })
  assert.equal((await ok('check_intersections')).text, 'Пересечений нет.')
  await ok('set_controls', { values: { arm_R_lift: -45 } }) // into the hip
  assert.match((await ok('check_intersections')).text, /R кисть → тело или одежда .*внутри \d+%.*освободится, если сдвинуть: .*к правому боку модели/)
  await ok('history', { action: 'undo' })
})

test('evaluate_pose gives a verdict, the fixes and changes nothing', async () => {
  await ok('reset_controls', { include_general: true }); await ok('set_controls', { values: { body: 0, hands: 0, face: 0 } })
  assert.match((await ok('evaluate_pose')).text, /^valid: true\. Проблем не найдено\.\nОпора стоп: L подошва; R подошва\./)
  await ok('set_controls', { values: { arm_R_lift: -45, knee_L_bend: -40 } })
  const pose = (await ok('get_pose')).text, { text } = await ok('evaluate_pose')
  assert.match(text, /^valid: false\.\nОшибки \(\d\):\nL_Calf .*knee_L_bend: -?\d+[^]*R кисть → тело или одежда[^]*resolve_intersections/)
  assert.equal((await ok('get_pose')).text, pose)
  await ok('reset_controls', { include_general: true })
})

test('resolve_intersections frees the hand with a small change of one arm', async () => {
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0, arm_R_lift: -45 } })
  const start = await state(), { text } = await ok('resolve_intersections')
  assert.match(text, /^R: кисть внутри \d\d% → [0-3]%, предплечье \d\d% → [0-3]%/)
  for (const m of text.matchAll(/ на (\d+)°/g)) assert.ok(Number(m[1]) <= 30, text)
  const now = await state()
  assert.ok(Object.keys({ ...now, ...start }).filter(k => now[k] !== start[k]).every(k => /^(arm|elbow|palm)_R_/.test(k)))
  assert.match((await ok('resolve_intersections')).text, /^Рукам двигаться не нужно/); assert.deepEqual(await state(), now)
  await ok('history', { action: 'undo' }); assert.deepEqual(await state(), start)
  await ok('reset_controls', { include_general: true })
})

test('press_hand closes the gap, is one step of history and leaves nothing for resolve_intersections', async () => {
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0, arm_R_lift: -35 } })
  const start = await state(), { text } = await ok('press_hand', { side: 'R' })
  assert.match(text, /^R: кисть сдвинулась на [\d.]+ см/); assert.doesNotMatch(text, /Не касаются/)
  assert.match((await ok('resolve_intersections')).text, /^Рукам двигаться не нужно/)
  await ok('history', { action: 'undo' }); assert.deepEqual(await state(), start)
  await ok('set_controls', { values: { arm_R_lift: 30 } })
  await fails('press_hand', { side: 'R' }, /place_hand/)
  await ok('reset_controls', { include_general: true })
})

test('place_hand reaches, stays outside, changes one arm and is one step of history', async () => {
  const start = await state()
  for (const [side, target] of [['L', 'hip'], ['R', 'belly'], ['L', { bone: 'Spine2', offset: [0, 0, 25] }]] as const) {
    const { text } = await ok('place_hand', { side, target, palm: typeof target === 'string' ? 'in' : 'keep' })
    assert.match(text, /^Кисть на месте/)
    for (const m of text.matchAll(/кисть → тело.*внутри (\d+)%/g)) assert.ok(Number(m[1]) <= 15, text)
    const extra = Object.keys(await state()).filter(k => !(k in start))
    assert.ok(extra.length && extra.every(k => new RegExp(`^(arm|elbow|palm)_${side}_`).test(k)), String(extra))
    await ok('history', { action: 'undo' }); assert.deepEqual(await state(), start)
  }
  assert.match((await ok('place_hand', { side: 'L', target: { bone: 'R_Foot', offset: [0, 0, 0] }, palm: 'keep' })).text, /^До места не дотянулась/)
  await ok('history', { action: 'undo' })
  await fails('place_hand', { side: 'L', target: { bone: 'Tail', offset: [0, 0, 0] } }, /Нет кости Tail/); assert.deepEqual(await state(), start)
  await ok('reset_controls', { include_general: true })
})

test('export_sims4: a package and a clip with the pose, checked joint by joint', async () => {
  await ok('set_controls', { values: { arm_L_lift: 30, knee_R_bend: 40 } })
  const pack = join(dir, 's4', 'pose.package'), { text } = await ok('export_sims4', { path: pack })
  assert.match(text, /a_CAS_trait_romantic_m_cockHeadAndSway_x/); assert.match(text, /отражение: да/)
  assert.ok(Number(text.match(/на ([\d.]+) см/)![1]) < .1, text)
  const bytes = await readFile(pack)
  assert.equal(bytes.toString('latin1', 0, 4), 'DBPF'); assert.equal(bytes.readUInt32LE(36), 2) // CLIP and CLIP_HEADER
  await fails('export_sims4', { path: pack }, /уже есть/)

  await ok('export_sims4', { path: join(dir, 'a_my_pose.clip') })
  const clip = await readFile(join(dir, 'a_my_pose.clip'))
  assert.equal(clip.readUInt32LE(0), 14); assert.ok(clip.includes('a_my_pose')); await readFile(join(dir, 'a_my_pose.clipheader'))
  // The author's own clip can serve as a template: the package then replaces that animation.
  assert.match((await ok('export_sims4', { path: join(dir, 'own.package'), template: join(dir, 'a_my_pose.clip') })).text, /клип a_my_pose\./)

  await fails('export_sims4', { path: join(dir, 'поза.clip') }, /латиница/); await fails('export_sims4', { path: join(dir, 'x.glb') }, /\.package или \.clip/)
  await fails('export_sims4', { path: join(dir, 'f.package'), sex: 'f' }, /нет шаблона .* template/)
  await fails('export_sims4', { path: join(dir, 'f.package'), template: join(dir, 'none.clip') }, /Нет шаблона/)
  await writeFile(join(dir, 'bad.clip'), Buffer.alloc(200)); await fails('export_sims4', { path: join(dir, 'f.package'), template: join(dir, 'bad.clip') }, /версия клипа 14/)
  await assert.rejects(readFile(join(dir, 'f.package')))
  await ok('reset_controls', { include_general: true })
})

test('comparing needs photos', async () => {
  await fails('evaluate_reference', {}, /Сначала вызовите load_reference/); await fails('compare_reference', {}, /load_reference/); await fails('match_view', {}, /load_reference/); await fails('refine_to_reference', { region: 'arm', side: 'L' }, /load_reference/); await fails('refine_face_to_reference', {}, /load_reference/)
  await fails('evaluate_reference', { yaws: [0] }, /вместе с path/); await fails('match_view', { yaws: [0] }, /вместе с path/)
})

test('the male model is Mortimer Goth from models/, without load_model', async () => {
  const count = async (sex: string) => {
    const file = join(dir, `${sex}.glb`)
    await ok('set_controls', { values: { sex } }); await ok('export', { format: 'glb', path: file })
    const data = await readFile(file), json = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)))
    assert.equal(json.images.length, 1)
    return json.accessors[0].count
  }
  await ok('reset_controls', { include_general: true })
  assert.equal(await count('male'), 20094)
  assert.notEqual(await count('female'), 20094)
  assert.deepEqual(await state(), {})
})

test('custom model: textures beside the file, pose kept, export, way back', async () => {
  const pose = join(dir, 'rest.json'), glb = join(dir, 'custom.glb'), folder = join(dir, 'model')
  await ok('reset_controls', { include_general: true })
  await fails('set_controls', { values: { sex: 'custom' } }, /сначала load_model/)
  await ok('set_controls', { values: { elbow_L_bend: 40 } })
  await ok('get_state', { path: pose })
  const bones = JSON.parse(await readFile(pose, 'utf8')).bones.map((b: any) => b.name)
  await mkdir(folder)
  await writeFile(join(folder, 'Hero.dae'), box(bones))
  await writeFile(join(folder, 'holiday.png'), png) // unrelated: must not become a texture
  const bare = (await ok('load_model', { path: folder })).text
  assert.match(bare, /Текстуры: нет/); assert.match(bare, /Hero_diffuse\.png/)
  await writeFile(join(folder, 'Hero_diffuse.png'), png); await writeFile(join(folder, 'Hero_normal.png'), png)
  const r = (await ok('load_model', { path: join(folder, 'Hero.dae') })).text
  assert.match(r, /рост 1\.80 м, вершин 24\./) // centimetres and Z up in the file
  assert.match(r, /diffuse — Hero_diffuse\.png, normal — Hero_normal\.png/); assert.match(r, /Не найдены текстуры: блики/)
  assert.deepEqual(await state(), { sex: 'custom', elbow_L_bend: 40 })
  assert.match((await ok('status')).text, new RegExp(`Модель DAE: ${join(folder, 'Hero.dae').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  const own = await ok('render', { views: ['front'] })
  await ok('export', { format: 'glb', path: glb })
  const data = await readFile(glb), json = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)))
  assert.equal(json.accessors[0].count, 24); assert.equal(json.images.length, 1)
  await ok('load_state', { path: pose })
  assert.equal((await state()).sex, 'custom')
  await ok('set_controls', { values: { sex: 'female' } })
  assert.notEqual((await ok('render', { views: ['front'] })).image, own.image)
  await ok('set_controls', { values: { sex: 'custom' } })
  assert.equal((await ok('render', { views: ['front'] })).image, own.image)
})

test('custom model: a bad file changes nothing', async () => {
  const bad = join(dir, 'bad.dae'), before = await state()
  await writeFile(bad, 'nonsense'); await fails('load_model', { path: bad }, /не корректный XML/)
  await writeFile(bad, box(['Spine', 'Head'])); await fails('load_model', { path: bad }, /не похож на риг Sims 4/)
  await fails('load_model', { path: join(dir, 'model'), textures: { diffuse: bad } }, /нужен PNG/)
  assert.deepEqual(await state(), before)
})

test('custom model: button and drag-and-drop in the window', async () => {
  const app = new PoseformApp(new SharedBrowser({ headless: true }))
  try {
    await app.run(async page => {
      const folder = join(dir, 'model'), card = page.locator('[data-sex="2"]')
      await page.setInputFiles('#modelFile', join(folder, 'Hero.dae'))
      await card.waitFor()
      assert.match(await page.locator('#modelHint').innerText(), /Не хватает текстур/)
      await page.setInputFiles('#modelFile', [join(folder, 'Hero_diffuse.png')])
      await page.waitForFunction(() => !document.getElementById('modelHint')!.textContent!.includes('Hero_diffuse'))
      await page.click('[data-sex="0"]'); assert.equal(await card.getAttribute('aria-pressed'), 'false')
      const dae = await readFile(join(folder, 'Hero.dae'), 'utf8')
      await page.evaluate(text => {
        const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File([text], 'Dropped.dae'))
        document.getElementById('view')!.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
      }, dae)
      await card.filter({ hasText: 'Dropped' }).waitFor()
      assert.equal(await card.getAttribute('aria-pressed'), 'true')
    })
  } finally { await app.close() }
})

test('load_state keeps brow and mouth shifts when a photo pose is taken from its bones', async () => {
  const before = join(dir, 'before-red-dress.json'), saved = join(dir, 'red-dress-again.json'), again = join(dir, 'red-dress-third.json')
  const pose = join(process.cwd(), 'poses', 'red-dress.json')
  const file = JSON.parse(await readFile(pose, 'utf8'))
  await ok('get_state', { path: before })
  assert.match((await ok('load_state', { path: pose })).text, /готовых поворотов/)
  await ok('get_state', { path: saved })
  const close = (want: any[], got: any[], label: string) => {
    for (const name of ['L_InBrow', 'R_InBrow', 'L_Mouth', 'R_Mouth', 'UpLip']) {
      const a = want.find((b: any) => b.name === name), b = got.find((b: any) => b.name === name)
      const parent = want[a.parent].name
      const local = (bones: any[], bone: any) => bone.position.map((v: number, i: number) => v - bones.find((p: any) => p.name === parent).position[i])
      const err = Math.hypot(...local(want, a).map((v: number, i: number) => v - local(got, b)[i]))
      assert.ok(err < .001, `${label} ${name} ${err}`)
    }
  }
  close(file.bones, JSON.parse(await readFile(saved, 'utf8')).bones, 'load')
  await ok('load_state', { path: saved })
  await ok('get_state', { path: again })
  close(file.bones, JSON.parse(await readFile(again, 'utf8')).bones, 'reload')
  await ok('load_state', { path: before })
})

test('load_state trusts the bones of a file whose own points give another pose', async () => {
  const a = join(dir, 'own.json'), b = join(dir, 'foreign.json'), c = join(dir, 'again.json')
  const bonesOf = async (f: string) => JSON.parse(await readFile(f, 'utf8')).bones
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'female', root__y: 150, knee_L_bend: 60 } })
  await ok('get_state', { path: a })
  assert.doesNotMatch((await ok('load_state', { path: a })).text, /готовых поворотов/)
  const file = JSON.parse(await readFile(a, 'utf8'))
  file.state.root__y = file.state.knee_L_bend = 0 // the turn is now only in the bones
  await writeFile(b, JSON.stringify(file))
  assert.match((await ok('load_state', { path: b })).text, /готовых поворотов/)
  for (const target of [c, join(dir, 'third.json')]) {
    await ok('get_state', { path: target })
    const want = await bonesOf(a), got = await bonesOf(target)
    want.forEach((w: any, i: number) => assert.ok(Math.abs(w.rotation.reduce((s: number, q: number, k: number) => s + q * got[i].rotation[k], 0)) > .9999, w.name))
    await ok('load_state', { path: target }) // a re-saved file keeps the pose
  }
})

test('saving and loading a pose again and again changes nothing', async () => {
  const path = join(dir, 'roundtrip.json'), before = join(dir, 'before-roundtrip.json')
  await ok('get_state', { path: before })
  const save = async () => { await ok('get_state', { path, overwrite: true }); return JSON.parse(await readFile(path, 'utf8')) }
  const same = (want: any, got: any, label: string) => {
    assert.deepEqual(got.state, want.state, label)
    want.bones.forEach((w: any, i: number) => {
      const g = got.bones[i], moved = Math.hypot(...w.position.map((v: number, k: number) => v - g.position[k]))
      assert.ok(moved < 1e-6, `${label}: ${w.name} moved ${moved * 1000} mm`)
      assert.ok(Math.abs(w.rotation.reduce((s: number, q: number, k: number) => s + q * g.rotation[k], 0)) > .999999, `${label}: ${w.name} turned`)
    })
  }
  const edits = { mouth__upper: 80, mouth__side: 40, corner_R_upper: 50, brow_L_knit: 60, cheek_L_height: 5, nose__tip: 30, jaw__open: 20, jaw__side: 30, head__y: 25, knee_L_bend: 30 }
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', ...edits } })
  const photo = await save()
  await ok('load_state', { path }); same(photo, await save(), 'photo pose')

  // A pose kept as bones, with shifts of its own under the controls.
  await ok('flip_pose')
  await ok('set_controls', { values: edits })
  for (const extra of [{}, { face: 50 }, { mirror: true, body: 70 }, { face: 0 }]) {
    await ok('set_controls', { values: { face: 100, body: 100, mirror: false, ...extra } })
    const first = await save()
    assert.ok(Object.keys(first.pose.offsets).length > 5)
    for (let i = 0; i < 3; i++) { await ok('load_state', { path }); same(first, await save(), JSON.stringify(extra)) }
  }

  // Older files have only the finished positions, or the shifts they were loaded with.
  await ok('set_controls', { values: { face: 100, body: 100, mirror: false } })
  const old = await save()
  delete old.pose.offsets
  for (const b of old.bones) delete b.offset
  await writeFile(path, JSON.stringify(old))
  await ok('load_state', { path })
  const again = await save()
  for (const name of ['UpLip', 'R_UpLip', 'R_InBrow', 'Jaw']) {
    const at = (f: any) => { const b = f.bones.find((b: any) => b.name === name); return b.position.map((v: number, k: number) => v - f.bones[b.parent].position[k]) }
    assert.ok(Math.hypot(...at(old).map((v: number, k: number) => v - at(again)[k])) < .001, name)
  }
  await ok('load_state', { path }); same(again, await save(), 'older file')

  // Taking the face from the same file keeps its shifts, the nose and the mouth area too.
  await ok('apply_parts', { path, parts: ['face'] })
  const mixed = await save()
  for (const b of again.bones) if (b.offset) assert.ok(Math.hypot(...b.offset.map((v: number, k: number) => v - mixed.bones.find((m: any) => m.name === b.name).offset[k])) < 1e-6, b.name)
  await ok('load_state', { path: before })
})

test('load_blend rejects a missing file and a path that is not .blend', async () => {
  await fails('load_blend', { path: join(dir, 'pose.json') }, /\.blend/)
  await fails('load_blend', { path: join(dir, 'missing.blend') }, /Нет файла/)
})

test('flip_pose rejects a missing file, a path that is not .blend and out without path', async () => {
  await fails('flip_pose', { path: join(dir, 'pose.json') }, /\.blend/)
  await fails('flip_pose', { path: join(dir, 'missing.blend') }, /Нет файла/)
  await fails('flip_pose', { out: join(dir, 'flipped.blend') }, /вместе с path/)
})

test('load_package rejects a missing file and a path that is not .package', async () => {
  await fails('load_package', { path: join(dir, 'pose.json') }, /\.package/)
  await fails('load_package', { path: join(dir, 'missing.package') }, /Нет файла/)
})

test('load_package restores the pose exported to Sims 4', async () => {
  const source = join(dir, 'package-source.json'), again = join(dir, 'package-again.json'), file = join(dir, 'roundtrip.package')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', knee_L_bend: 55, arm_R_lift: -40, mouth__smile: 80, brow_L_lift: 40 } })
  await ok('get_state', { path: source })
  await ok('export_sims4', { path: file })
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'female' } })
  const loaded = (await ok('load_package', { path: file })).text
  assert.match(loaded, /Из пакета/)
  assert.match((await ok('status')).text, /Модель: female/)
  await ok('set_controls', { values: { sex: 'male' } })
  await ok('load_package', { path: file })
  await ok('get_state', { path: again })
  const want = JSON.parse(await readFile(source, 'utf8')).bones, got = JSON.parse(await readFile(again, 'utf8')).bones
  for (const name of ['Pelvis', 'Head', 'L_Hand', 'R_Foot', 'L_Mouth']) {
    const w = want.find((b: any) => b.name === name), g = got.find((b: any) => b.name === name)
    assert.ok(Math.abs(w.rotation.reduce((s: number, q: number, k: number) => s + q * g.rotation[k], 0)) > .999, name)
  }
  for (const name of ['L_Mouth', 'R_Mouth', 'L_MidBrow']) {
    const a = want.find((b: any) => b.name === name).position, b = got.find((b: any) => b.name === name).position
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < .003, name)
  }
  await fails('load_package', { path: file, clip: 'нет-такого' }, /нет клипа/)
})

test('inspect_package and check_package describe a CAS package from export_sims4', async () => {
  const file = join(dir, 'inspect-cas.package')
  await ok('export_sims4', { path: file })
  const seen = (await ok('inspect_package', { path: file })).text
  assert.match(seen, /Тип: cas/)
  assert.match(seen, /a_CAS_trait_romantic_m_cockHeadAndSway_x/)
  assert.match(seen, /совпадает/)
  assert.match((await ok('check_package', { path: file })).text, /OK cas/)
  await fails('inspect_package', { path: join(dir, 'pose.json') }, /\.package/)
  await fails('check_package', { path: join(dir, 'missing.package') }, /Нет файла/)
})

test('export_pose_player writes a pack that check_package and load_package accept', async () => {
  const file = join(dir, 'player.package'), again = join(dir, 'player-again.json'), source = join(dir, 'player-source.json')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', knee_L_bend: 40, arm_R_lift: -25 } })
  await ok('get_state', { path: source })
  const written = (await ok('export_pose_player', {
    path: file, pack_name: 'poseform:PosePack_test', pose_name: 'poseform:test_pose',
    display: 'Test pack', description: 'Test pack description', pose_display: 'Test pose',
    pose_description: 'Test pose description', author: 'poseform',
  })).text
  assert.match(written, /poseform:PosePack_test/)
  assert.match((await ok('inspect_package', { path: file })).text, /Тип: pose_player/)
  assert.match((await ok('check_package', { path: file })).text, /OK pose_player/)
  await fails('export_pose_player', {
    path: file, pack_name: 'poseform:PosePack_test', pose_name: 'poseform:test_pose',
    display: 'Test pack', description: 'Test pack description', pose_display: 'Test pose',
    pose_description: 'Test pose description', author: 'poseform',
  }, /уже есть/)
  await fails('export_pose_player', {
    path: join(dir, 'cas-name.package'), pack_name: 'poseform:PosePack_test', pose_name: 'a_CAS_trait_romantic_m_cockHeadAndSway_x',
    display: 'Test pack', description: 'Test pack description', pose_display: 'Test pose',
    pose_description: 'Test pose description', author: 'poseform',
  }, /клипом черты CAS/)
  await ok('reset_controls', { include_general: true })
  await ok('load_package', { path: file, mirror: false })
  await ok('get_state', { path: again })
  const want = JSON.parse(await readFile(source, 'utf8')).bones, got = JSON.parse(await readFile(again, 'utf8')).bones
  for (const name of ['Pelvis', 'Head', 'L_Hand', 'R_Foot']) {
    const w = want.find((b: any) => b.name === name), g = got.find((b: any) => b.name === name)
    assert.ok(Math.abs(w.rotation.reduce((s: number, q: number, k: number) => s + q * g.rotation[k], 0)) > .999, name)
  }
})

test('load_package asks for tick when the clip has several frames', async () => {
  const source = join(dir, 'tick-source.package'), multi = join(dir, 'tick-multi.package')
  await ok('export_sims4', { path: source })
  await promisify(execFile)(process.env.PYTHON || 'python3', ['-c', `
import struct, sys
sys.path[:0] = ["src", "sims4_export/tools"]
import dbpf, clip_tick
src, dst = sys.argv[1], sys.argv[2]
out = []
for r in dbpf.list_resources(src):
    data = r.data()
    if r.type == 0x6B20C4F3:
        start, codec = clip_tick.codec_span(data)
        channels, palette, table = struct.unpack_from("<III", codec, 24)
        data_start = min(struct.unpack_from("<I", codec, table + i * 20)[0] for i in range(channels))
        head, body = bytearray(codec[:data_start]), bytearray()
        for i in range(channels):
            entry = table + i * 20
            off, = struct.unpack_from("<I", codec, entry)
            frames, kind = struct.unpack_from("<HB", codec, entry + 16)
            size = clip_tick.FRAME_SIZE[kind]
            key = codec[off:off + size]
            struct.pack_into("<I", head, entry, data_start + len(body))
            struct.pack_into("<H", head, entry + 16, 2)
            body += key + struct.pack("<H", 10) + key[2:]
        packed = bytes(head + body)
        data = data[:start - 4] + struct.pack("<I", len(packed)) + packed
    out.append((r.type, r.group, r.instance, data))
dbpf.write_package(dst, out)
`, source, multi], { cwd: process.cwd() })
  assert.match((await ok('inspect_package', { path: multi })).text, /кадры 2/)
  await fails('load_package', { path: multi }, /tick/)
  const loaded = (await ok('load_package', { path: multi, tick: 10 })).text
  assert.match(loaded, /тик 10/)
})

const blender = process.env.BLENDER || 'blender'
const hasBlender = await promisify(execFile)(blender, ['--version']).then(() => true, () => false)
const rig = join(process.cwd(), 'models/MortimerGoth/MortimerGoth.dae')
const hasRig = await readFile(rig).then(() => true, () => false)
const daeBlender = await (async () => {
  for (const name of [process.env.BLENDER_DAE, 'blender_45', process.env.BLENDER, 'blender'].filter(Boolean) as string[]) {
    const ok = await promisify(execFile)(name, ['-b', '--factory-startup', '--python-expr',
      "import bpy,sys; sys.exit(0 if 'collada_import' in dir(bpy.ops.wm) else 1)"]).then(() => true, () => false)
    if (ok) return name
  }
  return ''
})()

test('load_blend restores the bone pose of a Sims 4 rig', { skip: !hasBlender || !hasRig || !daeBlender }, async () => {
  const source = join(dir, 'blend-source.json'), again = join(dir, 'blend-again.json'), file = join(dir, 'pose.blend')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', knee_L_bend: 55, arm_R_lift: -40, mouth__smile: 80, brow_L_lift: 40 } })
  await ok('get_state', { path: source })
  await promisify(execFile)('python3', ['sims4_export/tools/poseform_to_sims4.py', 'blend', '--rig', rig, '--out', file, '--blender', daeBlender, source])
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'female' } })
  const loadedShot = await ok('load_blend', { path: file }), loaded = loadedShot.text
  assert.match(loaded, /Из Blender/)
  assert.ok(loadedShot.image, 'load_blend должен вернуть коллаж')
  assert.match(loaded, /front, three_quarter_left, model_left, back/)
  assert.match((await ok('status')).text, /Модель: female/) // the blend does not change the model on screen
  await ok('set_controls', { values: { sex: 'male' } })
  await ok('load_blend', { path: file })
  await ok('get_state', { path: again })
  const want = JSON.parse(await readFile(source, 'utf8')).bones, got = JSON.parse(await readFile(again, 'utf8')).bones
  want.forEach((w: any, i: number) => assert.ok(Math.abs(w.rotation.reduce((s: number, q: number, k: number) => s + q * got[i].rotation[k], 0)) > .999, w.name))
  for (const name of ['L_Mouth', 'R_Mouth', 'L_MidBrow']) {
    const a = want.find((b: any) => b.name === name).position, b = got.find((b: any) => b.name === name).position
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < .002, name) // smile and brows are translations, not rotations
  }
  await fails('load_blend', { path: file, action: 'нет-такого' }, /нет Action/)
})

test('flip_pose mirrors a .blend and load_blend restores the original sides', { skip: !hasBlender || !hasRig || !daeBlender }, async () => {
  const source = join(dir, 'flip-source.json'), file = join(dir, 'flip-pose.blend'), flipped = join(dir, 'flip-pose-out.blend')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', knee_L_bend: 55, arm_R_lift: -40 } })
  await ok('get_state', { path: source })
  await promisify(execFile)('python3', ['sims4_export/tools/poseform_to_sims4.py', 'blend', '--rig', rig, '--out', file, '--blender', daeBlender, source])
  await fails('flip_pose', { path: file }, /overwrite|уже есть/)
  const done = (await ok('flip_pose', { path: file, out: flipped })).text
  assert.match(done, /pose_flipped: да/)
  await ok('load_blend', { path: file })
  const original = (await ok('get_pose')).text
  await ok('load_blend', { path: flipped })
  const restored = (await ok('get_pose')).text
  assert.deepEqual(joint(restored, 'L_Hand'), joint(original, 'L_Hand'))
  await ok('load_blend', { path: flipped, mirror: false })
  const asCas = (await ok('get_pose')).text
  const left = joint(original, 'L_Hand'), right = joint(asCas, 'R_Hand')
  assert.ok(Math.abs(right[0] + left[0]) <= 2 && Math.abs(right[1] - left[1]) <= 2, `${right} vs ${left}`)
  await ok('flip_pose', { path: flipped, overwrite: true })
  await ok('load_blend', { path: flipped })
  assert.deepEqual(joint((await ok('get_pose')).text, 'L_Hand'), joint(original, 'L_Hand'))
})

const boneDot = (a: number[], b: number[]) => Math.abs(a.reduce((s, q, k) => s + q * b[k], 0))
const headYaw = (text: string) => Number(text.match(/Head \(голова\):[^\n]*азимут (-?\d+)/)![1])

test('keep and apply_parts take body from one pose and head with face from another', async () => {
  const face = join(dir, 'keep-face.json'), body = join(dir, 'keep-body.json'), mixed = join(dir, 'keep-mixed.json')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', body: 0, hands: 0, face: 0 } })
  await ok('set_controls', { values: { head__y: 28, mouth__smile: 70, brow_L_lift: 35, knee_R_bend: 8 } })
  await ok('get_state', { path: face })
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0 } })
  await ok('reset_controls')
  await ok('set_controls', { values: { knee_R_bend: 75, arm_L_lift: -35, head__y: -20, mouth__smile: 0 } })
  await ok('get_state', { path: body })
  await ok('load_state', { path: face })
  const kept = (await ok('load_state', { path: body, keep: ['head', 'face'] })).text
  assert.match(kept, /Оставлены части текущей позы: head, face/)
  await ok('get_state', { path: mixed, overwrite: true })
  const wantFace = JSON.parse(await readFile(face, 'utf8')).bones, wantBody = JSON.parse(await readFile(body, 'utf8')).bones
  const got = JSON.parse(await readFile(mixed, 'utf8')).bones
  for (const name of ['Head', 'L_Mouth', 'R_Mouth', 'L_MidBrow']) {
    const w = wantFace.find((b: any) => b.name === name), g = got.find((b: any) => b.name === name)
    assert.ok(boneDot(w.rotation, g.rotation) > .999, name)
  }
  for (const name of ['L_Mouth', 'R_Mouth', 'L_MidBrow']) {
    const local = (bones: any[], bone: any) => bone.position.map((v: number, i: number) => v - bones[bone.parent].position[i])
    const a = local(wantFace, wantFace.find((b: any) => b.name === name)), b = local(got, got.find((b: any) => b.name === name))
    const err = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
    assert.ok(err < .002, `${name} ${err}`)
  }
  for (const name of ['Pelvis', 'L_Calf', 'R_UpperArm']) {
    const w = wantBody.find((b: any) => b.name === name), g = got.find((b: any) => b.name === name)
    assert.ok(boneDot(w.rotation, g.rotation) > .999, name)
  }
  await ok('history', { action: 'undo' })
  await ok('get_state', { path: mixed, overwrite: true })
  const undone = JSON.parse(await readFile(mixed, 'utf8')).bones
  const head = wantFace.find((b: any) => b.name === 'Head'), calf = wantFace.find((b: any) => b.name === 'R_Calf')
  assert.ok(boneDot(head.rotation, undone.find((b: any) => b.name === 'Head').rotation) > .999)
  assert.ok(boneDot(calf.rotation, undone.find((b: any) => b.name === 'R_Calf').rotation) > .999)
  await ok('load_state', { path: body })
  await ok('apply_parts', { path: face, parts: ['head', 'face'] })
  await ok('get_state', { path: mixed, overwrite: true })
  const applied = JSON.parse(await readFile(mixed, 'utf8')).bones
  assert.ok(boneDot(wantFace.find((b: any) => b.name === 'Head').rotation, applied.find((b: any) => b.name === 'Head').rotation) > .999)
  assert.ok(boneDot(wantBody.find((b: any) => b.name === 'R_Calf').rotation, applied.find((b: any) => b.name === 'R_Calf').rotation) > .999)
  await fails('apply_parts', { path: face, parts: [] }, /parts/)
  await ok('reset_controls', { include_general: true })
})

test('apply_parts puts a face on a head that looks elsewhere without twisting it', async () => {
  const path = join(dir, 'turned-face.json')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { body: 0, hands: 0, face: 0, head__y: 40, jaw__open: 50 } })
  await ok('get_state', { path })
  await ok('reset_controls')
  await ok('set_controls', { values: { head__y: -30 } })
  await ok('apply_parts', { path, parts: ['face'] })
  assert.match((await ok('check_pose', { part: 'face' })).text, /^Искажений лица нет/)
  await ok('reset_controls', { include_general: true })
})

const joint = (text: string, bone: string) => text.match(new RegExp(`^${bone} .*?\\((-?\\d+), (-?\\d+), (-?\\d+)\\)`, 'm'))!.slice(1).map(Number)

test('flip_pose mirrors the current pose and a second call restores it', async () => {
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', body: 0, hands: 0, face: 0 } })
  await ok('set_controls', { values: { arm_L_lift: -35, knee_R_bend: 70, head__y: 18 } })
  const before = (await ok('get_pose')).text
  const left = joint(before, 'L_Hand'), right = joint(before, 'R_Hand')
  assert.match((await ok('flip_pose')).text, /отражена слева направо/)
  const flipped = (await ok('get_pose')).text
  const left2 = joint(flipped, 'L_Hand'), right2 = joint(flipped, 'R_Hand')
  assert.ok(Math.abs(left2[0] + right[0]) <= 2 && Math.abs(left2[1] - right[1]) <= 2 && Math.abs(left2[2] - right[2]) <= 2, `${left2} vs ${right}`)
  assert.ok(Math.abs(right2[0] + left[0]) <= 2 && Math.abs(right2[1] - left[1]) <= 2 && Math.abs(right2[2] - left[2]) <= 2, `${right2} vs ${left}`)
  assert.ok(Math.abs(headYaw(flipped) + headYaw(before)) <= 3, `${headYaw(before)} → ${headYaw(flipped)}`)
  await ok('history', { action: 'undo' })
  const undone = (await ok('get_pose')).text
  assert.deepEqual(joint(undone, 'L_Hand'), left)
  await ok('flip_pose')
  await ok('flip_pose')
  const again = (await ok('get_pose')).text
  const left3 = joint(again, 'L_Hand'), right3 = joint(again, 'R_Hand')
  assert.ok(Math.hypot(left3[0] - left[0], left3[1] - left[1], left3[2] - left[2]) <= 2, `${left} → ${left3}`)
  assert.ok(Math.hypot(right3[0] - right[0], right3[1] - right[1], right3[2] - right[2]) <= 2, `${right} → ${right3}`)
  await ok('reset_controls', { include_general: true })
})

test('set_head aims the head and other_side mirrors the turn', async () => {
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', body: 0, hands: 0, face: 0 } })
  await fails('set_head', {}, /yaw, pitch, roll или turn/)
  await fails('set_head', { turn: 'other_side', yaw: 10 }, /не сочетаются/)
  const aimed = (await ok('set_head', { yaw: 22, pitch: 8 })).text
  assert.match(aimed, /Голова: поворот 2[0-4]°/)
  const pose = (await ok('get_pose')).text
  assert.ok(Math.abs(headYaw(pose) - 22) <= 2, pose)
  assert.match(pose, /Head \(голова\):[^\n]*наклон [6-9]°|наклон 1[0-1]°/)
  const before = headYaw(pose)
  await ok('set_head', { turn: 'other_side' })
  const flipped = headYaw((await ok('get_pose')).text)
  assert.ok(Math.abs(flipped + before) <= 3, `${before} → ${flipped}`)
  await ok('set_head', { yaw: -12, relative: true })
  assert.ok(Math.abs(headYaw((await ok('get_pose')).text) - (flipped - 12)) <= 3)
  await ok('reset_controls', { include_general: true })
})

test('export_blend refuses the built-in female model without a rig', async () => {
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'female' } })
  await fails('export_blend', { path: join(dir, 'female.blend') }, /женской модели/)
})

test('export_mod writes a kit for the mod agent', async () => {
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'female', knee_R_bend: 40 } })
  const kit = join(dir, 'mod-kit')
  const { text } = await ok('export_mod', { path: kit })
  assert.match(text, /Комплект/)
  const pose = JSON.parse(await readFile(join(kit, 'pose.json'), 'utf8'))
  assert.ok(pose.bones.length > 50)
  const clip = await readFile(join(kit, 'pose.clip'))
  assert.equal(clip.readUInt32LE(0), 14)
  await readFile(join(kit, 'pose.clipheader'))
  await readFile(join(kit, 'preview_front.jpg'))
  await readFile(join(kit, 'preview_cas.jpg'))
  const manifest = JSON.parse(await readFile(join(kit, 'manifest.json'), 'utf8'))
  assert.equal(manifest.clip_name, 'pose')
  assert.equal(manifest.mirror, false)
  assert.equal(manifest.model.sex, 'female')
  await fails('export_mod', { path: kit }, /уже есть/)
})

test('export_blend writes a DAE rig and load_blend restores the bones', { skip: !hasBlender || !hasRig || !daeBlender }, async () => {
  const source = join(dir, 'export-blend-source.json'), again = join(dir, 'export-blend-again.json'), file = join(dir, 'exported.blend')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', knee_L_bend: 55, arm_R_lift: -40, mouth__smile: 80 } })
  await ok('get_state', { path: source })
  const written = (await ok('export_blend', { path: file })).text
  assert.match(written, /Сохранено/)
  assert.match(written, /MortimerGoth\.dae/)
  assert.match((await ok('status')).text, new RegExp(`Blend: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male' } })
  const loaded = await ok('load_blend', { path: file })
  assert.ok(loaded.image)
  await ok('get_state', { path: again })
  const want = JSON.parse(await readFile(source, 'utf8')).bones, got = JSON.parse(await readFile(again, 'utf8')).bones
  want.forEach((w: any, i: number) => assert.ok(Math.abs(w.rotation.reduce((s: number, q: number, k: number) => s + q * got[i].rotation[k], 0)) > .999, w.name))
})

test('a DAE-capable Blender builds a .blend from Mortimer Goth', { skip: !hasRig || !daeBlender }, async () => {
  const source = join(dir, 'dae-build.json'), file = join(dir, 'dae-build.blend')
  await ok('reset_controls', { include_general: true })
  await ok('set_controls', { values: { sex: 'male', arm_L_lift: 25 } })
  await ok('get_state', { path: source })
  await promisify(execFile)('python3', ['sims4_export/tools/poseform_to_sims4.py', 'blend', '--rig', rig, '--out', file, '--blender', daeBlender, source])
  const bytes = await readFile(file)
  assert.equal(bytes.toString('latin1', 0, 7), 'BLENDER')
})
