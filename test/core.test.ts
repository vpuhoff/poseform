import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { beforeEach, test } from 'node:test'
import { createCore } from '../src/core.ts'

const core = await createCore()
const CLEAN = { body: 0, hands: 0, face: 0 }
const bone = (name: string) => core.bones().find(b => b.name === name)!
const saved = async (name: string) => JSON.parse(await readFile(new URL(`../poses/${name}.json`, import.meta.url), 'utf8'))
/** Largest shift in metres and turn in degrees between the same bones. */
function apart(a: any[], b: any[]) {
  const pairs = a.map(x => [x, b.find(y => y.name === x.name)])
  return { moved: Math.max(...pairs.map(([x, y]) => Math.hypot(...x.position.map((v: number, i: number) => v - y.position[i])))),
    turned: Math.max(...pairs.map(([x, y]) => 2 * Math.acos(Math.min(1, Math.abs(x.rotation.reduce((s: number, v: number, i: number) => s + v * y.rotation[i], 0)))) * 180 / Math.PI)) }
}
beforeEach(() => core.reset())

test('every control can be set to both ends and gives finite geometry', () => {
  for (const [id, ends] of Object.entries(core.ranges)) for (const value of ends) {
    core.reset()
    core.set({ [id]: value })
    assert.ok(core.vertices().every(Number.isFinite), `${id} = ${value}`)
    for (const b of core.bones()) assert.ok(Math.abs(Math.hypot(...b.rotation) - 1) < 1e-6, `${id} = ${value}: ${b.name}`)
  }
})

test('invalid changes are atomic', () => {
  const before = core.state()
  for (const bad of [{ nothing: 1 }, { toString: 1 }, { body: 101 }, { body: NaN }, { body: true }, { mirror: 1 }, { sex: 1 }])
    assert.throws(() => core.set({ knee_L_bend: 20, ...bad } as any), JSON.stringify(bad))
  assert.deepEqual(core.state(), before)
})

test('the lowest vertex stands on the floor, and height lifts it', () => {
  const lowest = () => core.vertices().reduce((low, v, i) => i % 8 === 1 ? Math.min(low, v) : low, Infinity)
  assert.ok(Math.abs(lowest()) < 1e-6)
  const [, most] = core.ranges.root__height
  core.set({ root__height: most })
  assert.ok(Math.abs(lowest() - most / 100) < 1e-6)
})

test('the left and the right arm bend alike', () => {
  core.reset({ example: false })
  core.set({ elbow_L_bend: 70 })
  const left = bone('L_Hand').position
  core.reset({ example: false })
  core.set({ elbow_R_bend: 70 })
  const right = bone('R_Hand').position
  left.forEach((v, i) => assert.ok(Math.abs(v - (i ? right[i] : -right[i])) < 1e-3, `${left} ${right}`))
})

test('cores do not share the pose', async () => {
  const other = await createCore(), before = core.bones()
  other.set({ knee_L_bend: 90 })
  assert.deepEqual(core.bones(), before)
  assert.notDeepEqual(other.bones(), before)
})

test('checkPose finds a broken knee, its advice works, and nothing changes', () => {
  core.set(CLEAN)
  assert.deepEqual(core.checkPose().found, [])
  core.set({ knee_L_bend: -40 })
  const before = { state: core.state(), bones: core.bones(), vertices: core.vertices() }
  const [issue, ...rest] = core.checkPose().found
  assert.deepEqual([issue.bone, issue.axis, issue.broken, rest.length], ['L_Calf', 'flex', true, 0])
  assert.deepEqual({ state: core.state(), bones: core.bones(), vertices: core.vertices() }, before)
  core.set({ [issue.fix.id]: issue.fix.value })
  assert.deepEqual(core.checkPose().found, [])
})

test('footContact tells a standing foot from a raised one', () => {
  core.set(CLEAN)
  assert.deepEqual(core.footContact().feet.map((f: any) => f.stance), ['sole', 'sole'])
  core.set({ thigh_L_lift: 60, knee_L_bend: 60 })
  assert.deepEqual(core.footContact().feet.map((f: any) => f.stance), ['air', 'sole'])
})

test('a recognised pose changes the model under the same controls', async () => {
  core.set({ knee_L_bend: 20 })
  const before = core.bones(), { pose } = await saved('red-dress')
  core.setPose(pose)
  assert.equal(core.state().knee_L_bend, 20)
  assert.ok(apart(before, core.bones()).turned > 20)
  // Mirroring a photo pose swaps the feet too.
  core.set({ knee_L_bend: 0 })
  const left = bone('L_Foot').rotation
  core.set({ mirror: true })
  bone('R_Foot').rotation.forEach((v, i) => assert.ok(Math.abs(v - left[i] * (i === 1 || i === 2 ? -1 : 1)) < 1e-6))
})

test('a saved pose comes back the same, from points and from bones', async () => {
  for (const name of ['red-dress', 'hand-on-hip', 'poseink']) {
    core.load(await saved(name))
    core.set({ mouth__upper: 80, brow_L_knit: 60, jaw__open: 20, head__y: 25, mirror: true })
    const file = core.file()
    core.reset()
    assert.equal(core.load(JSON.parse(JSON.stringify(file))), 0, name)
    assert.deepEqual(core.state(), file.state)
    const { moved, turned } = apart(file.bones, core.bones())
    assert.ok(moved < 1e-6 && turned < .01, `${name}: ${moved} m, ${turned}°`)
  }
})

test('a file whose points give another pose is taken from its bones, with positions or without', () => {
  core.set({ root__y: 150, knee_L_bend: 60 })
  const file = core.file()
  file.state.root__y = file.state.knee_L_bend = 0 // the turn is now only in the bones
  for (const strip of [[], ['offset'], ['offset', 'position']]) {
    core.reset()
    const bones = file.bones.map(b => Object.fromEntries(Object.entries(b).filter(([key]) => !strip.includes(key))))
    assert.ok(core.load({ ...file, bones }) > 15)
    assert.ok(apart(file.bones, core.bones()).turned < 1, `without ${strip}`)
  }
})

test('a wrong file changes nothing', async () => {
  const before = core.file(), file = await saved('red-dress')
  for (const bad of [{}, { ...file, state: { ...file.state, sex: 1 } }, { ...file, state: { nothing: 1 } }, { ...file, pose: { points: 5 } }, { ...file, bones: [{ name: 'Head', rotation: [0, 0, 0, 0] }] }])
    assert.throws(() => core.load(bad))
  assert.throws(() => core.setPose({ points: 5 }))
  assert.deepEqual(core.file(), before)
})
