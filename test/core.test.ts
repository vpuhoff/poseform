import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { createCore } from '../src/core.ts'

const core = await createCore()
const CLEAN = { body: 0, hands: 0, face: 0 }
const bone = (name: string) => core.bones().find(b => b.name === name)!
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
