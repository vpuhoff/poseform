// Hands of a pose from a photo. Apart from core.test.ts because every search for an arm takes seconds in Node, and files run side by side.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { beforeEach, test } from 'node:test'
import { createCore } from '../src/core.ts'

const core = await createCore()
const bone = (name: string) => core.bones().find(b => b.name === name)!
beforeEach(() => core.reset())

// Points recognised on one photo of a woman who holds her face in her hands. Seen from the side they gave palms in the air before the face.
test('place_hand brings hands from a photo to the face and leaves the elbows where the photo has them', async () => {
  const photo = JSON.parse(await readFile(new URL('./hands-on-cheeks.json', import.meta.url), 'utf8'))
  core.setPose(photo)
  const off = core.handsOffFace()
  assert.deepEqual(off.map((h: any) => h.side), ['L', 'R'])
  for (const { gap } of off) assert.ok(gap > 10, String(gap))
  for (const side of ['L', 'R'] as const) {
    const r = core.placeHand(side, 'cheek')
    assert.ok(r.held && r.gap < 3 && r.miss < 9, JSON.stringify(r))
    const [shoulder, elbow] = ['UpperArm', 'Forearm'].map(n => bone(`${side}_${n}`).position)
    assert.ok(shoulder[1] - elbow[1] > .08, `${side}: the elbow is only ${shoulder[1] - elbow[1]} m below the shoulder`)
  }
  assert.deepEqual(core.handsOffFace(), [])
  assert.ok(!core.checkPose(false, 'body').found.some((f: any) => f.broken))
})

test('place_hand lets go of the photo when the place is elsewhere', async () => {
  core.setPose(JSON.parse(await readFile(new URL('./hands-on-cheeks.json', import.meta.url), 'utf8')))
  const r = core.placeHand('L', 'hip')
  assert.equal(r.held, false)
  assert.ok(r.miss < 3, String(r.miss))
})

// Points from three photos of a girl who sits and holds her shins. The left forearm came out between the thighs and the shins.
test('resolve_intersections brings an arm from a photo around the shins, not over the knees', async () => {
  core.setPose(JSON.parse(await readFile(new URL('./hugging-knees.json', import.meta.url), 'utf8')))
  core.sitOnFloor()
  const at = (name: string) => bone(name).position, before = { hand: at('L_Hand'), elbow: at('L_Forearm') }
  const r = core.resolveIntersections(['L'])
  const share = (list: any[]) => Math.max(0, ...list.filter(c => /^L (кисть|предплечье)/.test(c.part)).map(c => c.share))
  assert.ok(share(r.before) > .4 && share(r.after) < .1, JSON.stringify(r.arms))
  // The main photo is from the front: across the frame the arm stays, towards the camera it moves.
  for (const [name, old] of [['L_Hand', before.hand], ['L_Forearm', before.elbow]] as const) assert.ok(Math.hypot(at(name)[0] - old[0], at(name)[1] - old[1]) < .06, name)
  assert.ok(at('L_Hand')[2] - before.hand[2] > .15)
  assert.ok(at('L_Hand')[1] < at('L_Calf')[1] + .05, 'the wrist is not over the knee')
  assert.ok(!core.checkPose(false, 'body').found.some((f: any) => f.broken))
  // The hand then lies down on the leg, and the forearm is not pushed into the shin that it crosses.
  const pressed = core.pressHand('L', 10)
  assert.ok(Object.values<number>(pressed.after).filter(gap => gap < .7).length >= 4, JSON.stringify(pressed.after))
  assert.ok(share(pressed.clash) < .1, JSON.stringify(pressed.clash))
  // Near 90° the joint is still fine, but the skin inside the elbow crumples.
  const twist = core.checkPose(true, 'body').angles!.find((a: any) => a.bone === 'L_Forearm').twist
  assert.ok(Math.abs(twist) < 85, String(twist))
  assert.ok(!core.checkPose(false, 'body').found.some((f: any) => f.broken))
})
