import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { beforeEach, test } from 'node:test'
import { createCore } from '../src/core.ts'
import { mergeParts } from '../src/parts.ts'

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

test('checkPose finds an arm whose twist pinches the shoulder', () => {
  const twist = (degrees: number) => { const a = degrees * Math.PI / 360; return [Math.sin(a), 0, 0, Math.cos(a)] }
  const times = ([x, y, z, w]: number[], [a, b, c, d]: number[]) => [w * a + x * d + y * c - z * b, w * b - x * c + y * d + z * a, w * c + x * b - y * a + z * d, w * d - x * a - y * b - z * c]
  for (const side of ['L', 'R']) for (const sign of [1, -1]) {
    core.reset({ example: false })
    core.set({ [`arm_${side}_roll`]: 45 * sign })
    assert.deepEqual(core.checkPose().found, [])
    core.set({ [`arm_${side}_roll`]: 64 * sign })
    const { found: [issue, ...rest] } = core.checkPose()
    assert.deepEqual([issue.bone, issue.axis, issue.broken, Math.round(issue.value), rest.length], [`${side}_ShoulderTwist`, 'twist', true, 64 * sign, 0])
    core.set({ [issue.fix.id]: issue.fix.value })
    assert.deepEqual(core.checkPose().found, [])
    // Past the limit of the arm itself there is one message, not two.
    core.set({ [`arm_${side}_roll`]: 130 * sign })
    assert.deepEqual(core.checkPose().found.map((f: any) => f.bone), [`${side}_UpperArm`])
  }
  // The same arm is fine once ShoulderTwist takes a third of the twist back.
  core.reset({ example: false })
  const shoulder = bone('R_UpperArm').position, along = bone('R_Forearm').position.map((v, i) => v - shoulder[i]), length = Math.hypot(...along)
  core.set({ arm_R_roll: 64 })
  const { bones } = core.file(), at = (name: string) => bones.find(b => b.name === name)!
  const back = (degrees: number) => { const [s, , , c] = twist(degrees); return [...along.map(v => v / length * s), c] }
  const eased = (degrees: number) => Object.fromEntries(bones.map(b => [b.name, b.name === 'R_ShoulderTwist' ? times(at('R_UpperArm').rotation, back(degrees)) : b.rotation]))
  core.reset({ example: false })
  core.setPose({ bones: eased(21) }) // the right arm counts turns the other way round
  assert.deepEqual(core.checkPose().found, [])
  core.setPose({ bones: eased(-21) })
  assert.deepEqual(core.checkPose().found.map((f: any) => f.bone), ['R_ShoulderTwist'])
})

test('checkPose asks to look at a raised clavicle but does not call it broken', () => {
  for (const side of ['L', 'R']) {
    core.reset({ example: false })
    core.set({ [`collar_${side}_lift`]: 15 })
    assert.deepEqual(core.checkPose().found, [])
    core.set({ [`collar_${side}_lift`]: 40 })
    const { found: [issue, ...rest] } = core.checkPose()
    assert.deepEqual([issue.bone, issue.axis, issue.broken, issue.fix.id, rest.length], [`${side}_Clavicle`, 'side', false, `collar_${side}_lift`, 0])
  }
})

test('footContact tells a standing foot from a raised one', () => {
  core.set(CLEAN)
  assert.deepEqual(core.footContact().feet.map((f: any) => f.stance), ['sole', 'sole'])
  core.set({ thigh_L_lift: 60, knee_L_bend: 60 })
  assert.deepEqual(core.footContact().feet.map((f: any) => f.stance), ['air', 'sole'])
})

test('evaluatePose puts all the checks in one list, errors first, and changes nothing', () => {
  assert.deepEqual(core.evaluatePose(), { valid: true, problems: [] }) // the example stands on one leg, and that is fine
  core.set(CLEAN)
  assert.deepEqual(core.evaluatePose(), { valid: true, problems: [] })
  core.set({ collar_L_lift: 40, arm_R_lift: -45, knee_L_bend: -40 }) // suspicious, a hand in the hip, broken
  const before = { state: core.state(), bones: core.bones(), vertices: core.vertices() }
  const { valid, problems } = core.evaluatePose(), errors = problems.filter(p => p.severity === 'error')
  assert.equal(valid, false)
  assert.deepEqual(problems.slice(0, errors.length), errors)
  assert.ok(errors[0].about === 'joint' && errors[0].issue.bone === 'L_Calf')
  assert.ok(errors.some(p => p.about === 'clash' && p.clash.part === 'R кисть'))
  assert.ok(problems.some(p => p.severity === 'warning' && p.about === 'joint' && p.issue.bone === 'L_Clavicle'))
  assert.deepEqual({ state: core.state(), bones: core.bones(), vertices: core.vertices() }, before)
})

test('evaluatePose warns about a foot just above the floor but not about a raised one', () => {
  for (const [lift, warned] of [[10, true], [60, false]] as const) {
    core.reset()
    core.set({ ...CLEAN, thigh_L_lift: lift, knee_L_bend: lift })
    const { valid, problems } = core.evaluatePose()
    assert.equal(valid, true)
    assert.deepEqual(problems.map(p => p.about === 'foot' && p.foot.side), warned ? ['L'] : [])
  }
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

/** Points of a person in model axes: how far the body leans forwards and the thighs are raised, in degrees. */
function bowed(lean: number, raised = 0) {
  const at = (x: number, y: number, z: number) => [x, -y, -z], sin = (a: number) => Math.sin(a * Math.PI / 180), cos = (a: number) => Math.cos(a * Math.PI / 180)
  const world = Array.from({ length: 33 }, () => [0, 0, 0]), points: Record<number, number[]> = {}
  for (const [i, side] of [[0, 1], [1, -1]]) {
    const knee = [-.4 * cos(raised), .4 * sin(raised)]
    world[11 + i] = at(side * .17, .5 * cos(lean), .5 * sin(lean)); world[23 + i] = at(side * .1, 0, 0)
    world[25 + i] = at(side * .1, knee[0], knee[1]); world[27 + i] = at(side * .1, knee[0] - .4, knee[1])
  }
  for (const i of [11, 12, 23, 24, 25, 26, 27, 28]) points[i] = world[i]
  return { points, world, aspect: 1, depth: true }
}
/** Degrees forwards: of the line from the hips to the shoulders, and of the hips themselves. */
function leans() {
  const mid = (n: string) => [0, 1, 2].map(i => (bone('L_' + n).position[i] + bone('R_' + n).position[i]) / 2), [hips, top] = [mid('Thigh'), mid('UpperArm')], [x, , , w] = bone('Pelvis').rotation
  return { line: Math.atan2(top[2] - hips[2], top[1] - hips[1]) * 180 / Math.PI, hips: 2 * Math.atan2(x, w) * 180 / Math.PI }
}

test('a body that leans on photos from several sides leans from the hips, unless the thighs are in the way', () => {
  for (const lean of [-15, 0, 25, 50]) {
    core.setPose({ ...bowed(lean), lean: true })
    assert.ok(Math.abs(leans().line - lean) < 2, `${lean}: ${JSON.stringify(leans())}`)
    assert.ok(!core.checkPose(false, 'body').found.some((f: any) => f.broken && /Spine|Thigh/.test(f.bone)), String(lean))
    const { line } = leans()
    core.set({ mirror: true })
    assert.ok(Math.abs(leans().line - line) < 1e-3)
    core.set({ mirror: false })
  }
  // A pose saved before, or from one photo, keeps its hips level.
  core.setPose(bowed(25))
  assert.ok(Math.abs(leans().hips) < .1 && leans().line < 15, JSON.stringify(leans()))
  // Sitting with the knees at the chest: the hips have no room, the back bends as before.
  core.setPose({ ...bowed(25, 130), lean: true })
  assert.ok(Math.abs(leans().hips) < .1, JSON.stringify(leans()))
  core.setPose({ ...bowed(50, 100), lean: true })
  assert.ok(leans().hips > 10 && leans().hips < 22, JSON.stringify(leans()))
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

test('a face taken without its head follows the head it is put on', () => {
  const pose = (values: Record<string, number>) => { core.reset({ example: false }); core.set(values); return core.file() }
  const face = pose({ head__y: 40, head__x: 15, jaw__open: 50, eye_L_horizontal: 10, mouth__smile: 80, jaw__side: 40 })
  const head = pose({ head__y: -30, neck__z: 20, knee_L_bend: 40 })
  // The same edits made by hand: the face of one pose on the head of the other.
  const want = pose({ head__y: -30, neck__z: 20, knee_L_bend: 40, jaw__open: 50, eye_L_horizontal: 10, mouth__smile: 80, jaw__side: 40 })
  const bare = (file: typeof face) => ({ ...file, bones: file.bones.map(({ offset, ...bone }) => bone) })
  for (const [name, merged] of Object.entries({
    'face from the file': mergeParts(face, head, ['body', 'hands', 'head']), 'face kept': mergeParts(head, face, ['face']),
    'without offsets': mergeParts(bare(face), bare(head), ['body', 'hands', 'head']),
  })) {
    core.load(merged)
    const { moved, turned } = apart(want.bones, core.bones())
    assert.ok(turned < .1 && moved < 1.5e-3, `${name}: ${turned}°, ${moved * 1000} mm`)
    assert.deepEqual(core.checkPose(false, 'face').found, [], name)
  }
})

test('hands taken without the arms keep their bend at the wrist', () => {
  const pose = (values: Record<string, number>) => { core.reset({ example: false }); core.set(values); return core.file() }
  const grip = { palm_L_bend: 40, palm_L_curl: 60, palm_R_side: 20, Index_R_middle: 50 }
  const hands = pose({ ...grip, arm_L_lift: -60, elbow_L_bend: 100, arm_R_forward: 70 })
  const arms = { arm_L_lift: 20, elbow_L_bend: 30, elbow_R_bend: 90, chest__y: 20 }
  const body = pose(arms), want = pose({ ...arms, ...grip })
  for (const [name, merged] of Object.entries({ 'hands from the file': mergeParts(hands, body, ['body', 'head', 'face']), 'hands kept': mergeParts(body, hands, ['hands']) })) {
    core.load(merged)
    const { moved, turned } = apart(want.bones, core.bones())
    assert.ok(turned < .1 && moved < 1e-3, `${name}: ${turned}°, ${moved * 1000} mm`)
  }
})

test('place_hand puts a hand behind the back and the head without breaking the arm', () => {
  for (const [side, target] of [['L', 'lower_back'], ['R', 'lower_back'], ['L', 'upper_back'], ['R', 'head_back']] as const) {
    core.reset()
    core.set(CLEAN)
    const { miss, changed } = core.placeHand(side, target), { valid, problems } = core.evaluatePose()
    assert.ok(miss < 3, `${side} ${target}: ${miss}`)
    assert.ok(valid, `${side} ${target}: ${JSON.stringify(problems)}`)
    // Only the way behind the head needs the collarbone.
    assert.ok(Object.keys(changed).every(id => new RegExp(`^(arm|elbow|palm${target === 'head_back' ? '|collar' : ''})_${side}_`).test(id)), Object.keys(changed).join())
  }
})

test('press_hand lays a hovering hand on the body with a small change of that arm', () => {
  core.set({ ...CLEAN, arm_R_lift: -35 })
  const start = core.state(), r = core.pressHand('R')
  assert.ok(r.before['указательный'] > 5)
  for (const [part, gap] of Object.entries<number>(r.after)) assert.ok(Math.abs(gap) < .7, `${part}: ${gap}`)
  assert.ok(r.moved < 7, String(r.moved))
  assert.deepEqual(core.checkPose().found, [])
  for (const c of core.intersections()) assert.ok(c.depth < .7, `${c.part}: ${c.depth}`)
  const now = core.state()
  assert.ok(Object.keys(now).filter(k => now[k] !== start[k]).every(k => /^(arm|elbow|palm|Thumb|Index|Mid|Ring|Pinky)_R_/.test(k)))
})

test('press_hand leaves a hand that is far away as it was', () => {
  core.set({ ...CLEAN, arm_R_lift: 30 })
  const before = core.file()
  assert.throws(() => core.pressHand('R'), /дальше 5 см/)
  assert.deepEqual(core.file(), before)
})

test('sitOnFloor lowers a hovering seat with small turns and keeps the chest and the head', () => {
  // The knees are drawn up and only the feet are on the floor, as after a photo of a person who sits.
  core.reset({ example: false })
  core.set({ thigh_L_lift: 125, thigh_R_lift: 125, knee_L_bend: 95, knee_R_bend: 95, lower__x: 15 })
  assert.ok(core.footContact().seat.floats)
  assert.ok(core.evaluatePose().problems.some(p => p.about === 'seat'))
  const before = core.bones(), start = core.state(), r = core.sitOnFloor()
  assert.ok(r.before.seat > 8 && r.after.seat < .7, JSON.stringify(r))
  for (const gap of Object.values<number>(r.after.feet)) assert.ok(gap < .7, JSON.stringify(r))
  for (const [id, v] of Object.entries<number>(r.changed)) if (!/^foot/.test(id)) assert.ok(Math.abs(v - Number(start[id])) <= 15, `${id}: ${start[id]} → ${v}`)
  for (const name of ['Spine2', 'Head']) assert.ok(apart([{ ...before.find(b => b.name === name)!, position: [0, 0, 0] }], [{ ...bone(name), position: [0, 0, 0] }]).turned < 8, name)
  assert.ok(!core.evaluatePose().problems.some(p => p.about === 'seat'))
  assert.deepEqual(core.sitOnFloor().changed, {}) // a pose that sits is left alone
})

test('sitOnFloor refuses poses that do not sit on the floor and changes nothing', () => {
  const both = (thigh: number, knee: number) => ({ thigh_L_lift: thigh, thigh_R_lift: thigh, knee_L_bend: knee, knee_R_bend: knee })
  for (const values of [{}, both(88, 88), { ...both(100, 120), foot_L_flex: 25, foot_R_flex: 25, lower__x: 20 }, { root__x: -90 }]) {
    core.reset({ example: false }); core.set(values as any)
    const before = core.state()
    assert.equal(core.footContact().seat.floats, false)
    assert.throws(() => core.sitOnFloor(), /не похожа на сидящую/)
    assert.deepEqual(core.state(), before)
  }
})
