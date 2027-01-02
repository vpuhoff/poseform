import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { PoseformApp } from '../src/app.ts'
import { SharedBrowser } from '../src/browser.ts'
import { createCore } from '../src/core.ts'
import { connect } from './client.ts'
import { png } from './dae.ts'
import { describeEvaluation, describeRefined, photoPoints, weakJoints } from '../src/report.ts'

// A pose in model axes (x to the person's left, y up, z forward), MediaPipe joint numbers.
const BODY: Record<number, number[]> = {
  0: [.02, .62, .12], 11: [.18, .45, 0], 12: [-.18, .47, .03], 13: [.25, .3, .24], 14: [-.42, .4, -.1], 15: [.12, .35, .47], 16: [-.5, .64, -.02],
  17: [.08, .36, .56], 18: [-.53, .73, -.03], 19: [.1, .41, .56], 20: [-.48, .73, .02], 23: [.1, 0, 0], 24: [-.1, 0, .02],
  25: [.14, -.38, .18], 26: [-.12, -.42, .02], 27: [.13, -.75, -.02], 28: [-.13, -.84, -.02], 31: [.15, -.8, .13], 32: [-.15, -.88, .13],
}
/** What the detector returns for a camera at this angle: the picture is exact, the depth is flattened. */
function photo(yaw: number, flatten = .5, hidden: number[] = [], pitch = 0) {
  const c = Math.cos(yaw * Math.PI / 180), s = Math.sin(yaw * Math.PI / 180)
  const cp = Math.cos(pitch * Math.PI / 180), sp = Math.sin(pitch * Math.PI / 180)
  const seen = Object.fromEntries(Object.entries(BODY).map(([i, [x, y, z]]) => {
    const side = x * c - z * s, depth = x * s + z * c
    return [i, [side, y * cp - depth * sp, y * sp + depth * cp]]
  }))
  return {
    landmarks: [Array.from({ length: 33 }, (_, i) => ({ x: .5 + (seen[i]?.[0] ?? 0) / 3, y: .5 - (seen[i]?.[1] ?? 0) / 3, z: 0, visibility: seen[i] && !hidden.includes(i) ? 1 : 0 }))],
    worldLandmarks: [Array.from({ length: 33 }, (_, i) => ({ x: seen[i]?.[0] ?? 0, y: -(seen[i]?.[1] ?? 0), z: -(seen[i]?.[2] ?? 0) * flatten }))],
  }
}

const app = new PoseformApp(new SharedBrowser({ headless: true }))
let s: Awaited<ReturnType<typeof connect>>
before(async () => { s = await connect() })
after(async () => { await app.close(); await s.client.close() })

/** Runs reference() with the detector replaced by prepared answers, one per photo; needs no network. */
const recognise = (photos: (ReturnType<typeof photo> | null)[], transfer = true, yaws: number[] | null = null) => app.run(page => page.evaluate(async ([photos, data, transfer, yaws]) => {
  const w = window as any, original = w.detector, files = photos.map((_, i) => ({ data, mime: 'image/png', name: `${i}.png` }))
  let next = photos.length // photos are read from last to first
  w.detector = async (which: string) => ({ detect: () => which === 'Pose' && photos[--next] || { landmarks: [] } })
  try {
    const before = w.__poseform.snapshot().pose, result = await w.__poseform.reference(files, transfer, yaws ?? undefined), pose = w.__poseform.snapshot().pose
    w.__poseform.history(-1, 1)
    return { result, pose, changed: JSON.stringify(before) !== JSON.stringify(pose), undone: JSON.stringify(before) === JSON.stringify(w.__poseform.snapshot().pose) }
  } finally { w.detector = original }
}, [photos, png.toString('base64'), transfer, yaws] as const))

/** Largest angle between the bones of the pose and the true ones. */
function error(world: number[][]) {
  const pairs = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28], [27, 31]]
  return Math.max(...pairs.map(([a, b]) => {
    const u = BODY[b].map((v, i) => v - BODY[a][i]), v = world[b].map((v, i) => (v - world[a][i]) * (i ? -1 : 1))
    return Math.acos(Math.min(1, u.reduce((sum, x, i) => sum + x * v[i], 0) / Math.hypot(...u) / Math.hypot(...v))) * 180 / Math.PI
  }))
}

test('several photos restore the depth one photo loses, in the frame of the first', async () => {
  const one = await recognise([photo(0)]), many = await recognise([photo(0), photo(80), photo(-50)])
  assert.ok(error(one.pose.world) > 12, `one photo: ${error(one.pose.world)}`)
  assert.ok(error(many.pose.world) < 6, `three photos: ${error(many.pose.world)}`)
  const angles = many.result.photos.map((p: any) => p.view.yaw)
  ;[0, 80, -50].forEach((yaw, i) => assert.ok(Math.abs(angles[i] - yaw) < 10, `${angles}`))
  assert.ok(many.changed && many.undone) // one step of history
})

test('the merged pose stands upright even if the first photo is taken from above', async () => {
  const { result, pose } = await recognise([photo(0, .5, [], 20), photo(85), photo(-60)])
  assert.ok(error(pose.world) < 8, `${error(pose.world)}`)
  assert.ok(Math.abs(result.photos[0].view.pitch - 20) < 8, `${result.photos[0].view.pitch}`)
})

test('a flat foot on the photo is a flat foot on the model', async () => {
  const angle = await app.run(page => page.evaluate(() => {
    const w = window as any, P = w.__poseform, bone = (0, eval)('n => B[n].q')
    // From the ankle to the tip of the toes a flat foot goes about 22° down.
    const world = Array.from({ length: 33 }, () => [0, 0, 0]); world[31] = [0, .075, -.185]
    P.apply({ sex: 1 }, { points: { 27: [.5, .5, 0], 31: [.5, .575, 0] }, world, aspect: 1 })
    const q = bone('L_Foot'); P.history(-1, 1)
    return 2 * Math.acos(Math.min(1, Math.abs(q[3]))) * 180 / Math.PI
  }))
  assert.ok(angle < 5, `${angle}`)
})

/** Applies detector points and returns what check_pose finds, with some angles and bone directions. */
const transferred = (body: Record<number, number[]>, fist = false) => app.run(page => page.evaluate(([body, fist]) => {
  const w = window as any, P = w.__poseform, page = (0, eval)('({ B, digits, add, sub, mul, dot, unit, cross, axis, rotate })')
  const { B, digits, add, sub, mul, dot, unit, cross, axis, rotate } = page
  const world = Array.from({ length: 33 }, (_, i) => { const [x, y, z] = body[i] ?? [0, 0, 0]; return [x, -y, -z] })
  const pose: any = { points: Object.fromEntries(Object.entries(body).map(([i, [x, y]]) => [i, [.5 + x / 3, .5 - y / 3, 0]])), world, aspect: 1 }
  // A fist on the hand at rest: every finger closes by 70, 90 and 60 degrees in its own plane.
  if (fist) for (const [side, name] of [['L', 'left'], ['R', 'right']]) {
    const at = (n: string) => B[side + '_' + n].rest, dir = (a: string, b: string) => unit(sub(at(b), at(a)))
    const palm = mul(unit(cross(dir('Hand', 'Mid0'), dir('Pinky0', 'Index0'))), side === 'L' ? 1 : -1), hand = [at('Hand')]
    for (const [i, finger] of digits.entries()) {
      let point = at(finger + 0), closed = 0
      hand[1 + i * 4] = point
      for (let z = 0; z < 3; z++) {
        const along = z < 2 ? dir(finger + z, finger + (z + 1)) : dir(finger + 1, finger + 2)
        closed += i ? [70, 90, 60][z] : 10
        point = add(point, mul(rotate(axis(cross(along, palm), closed * Math.PI / 180), along), .03))
        hand[2 + i * 4 + z] = point
      }
    }
    pose[name] = hand.map(([x, y, z]: number[]) => [x, -y, -z])
  }
  P.apply({ ...P.defaults(), sex: 1 }, pose)
  const { found, angles } = P.checkPose(true), way = (a: string, b: string) => unit(sub(B[b].pos, B[a].pos))
  const off = (a: string, b: string, i: number, j: number) => !body[i] || !body[j] ? 0 : Math.acos(Math.min(1, dot(way(a, b), unit(sub(body[j], body[i]))))) * 180 / Math.PI
  const result = { found: found.map((f: any) => `${f.bone} ${f.axis} ${Math.round(f.value)}`), angles: Object.fromEntries(angles.map((a: any) => [a.bone, a])),
    shins: [off('L_Calf', 'L_Foot', 25, 27), off('R_Calf', 'R_Foot', 26, 28)], front: rotate(B.Pelvis.q, [0, 0, 1]) }
  P.history(-1, 1)
  return result
}, [body, fist] as const))

test('a fist from a photo closes without twisting the fingers', async () => {
  const { found, angles } = await transferred({ 11: [.18, .45, 0], 12: [-.18, .45, 0], 23: [.1, 0, 0], 24: [-.1, 0, 0] }, true)
  assert.deepEqual(found, [])
  for (const side of ['L', 'R']) for (const finger of ['Index', 'Mid', 'Ring', 'Pinky']) for (const [z, bend] of [70, 90, 60].entries()) {
    const a = angles[`${side}_${finger}${z}`]
    assert.ok(Math.abs(a.flex - bend) < 6 && Math.abs(a.twist) < 5, `${side}_${finger}${z}: ${JSON.stringify(a)}`)
  }
})

test('a leg turned outwards bends at the knee, not sideways', async () => {
  // The right knee and toes look 40 degrees outwards; the shin goes back in the same plane.
  const out = [-Math.sin(.7), 0, Math.cos(.7)], knee = [-.12, -.4, .06], ankle = knee.map((v, i) => v - out[i] * .2 - (i === 1 ? .35 : 0))
  const { found, angles, shins } = await transferred({ ...BODY, 11: [.18, .45, 0], 12: [-.18, .45, 0], 24: [-.1, 0, 0], 26: knee, 28: ankle, 32: ankle.map((v, i) => v + out[i] * .15 - (i === 1 ? .06 : 0)) })
  assert.ok(!found.some((f: string) => /Calf|Thigh/.test(f)), found.join(', '))
  assert.ok(Math.abs(angles.R_Thigh.twist) > 20, JSON.stringify(angles.R_Thigh))
  assert.ok(Math.max(...shins) < 6, `${shins}`) // and still points where it does on the photo
})

test('a person seen from the back is turned from the hips, not twisted in the waist', async () => {
  const turned = (yaw: number) => { const a = yaw * Math.PI / 180; return Object.fromEntries(Object.entries(BODY).map(([i, [x, y, z]]) => [i, [x * Math.cos(a) + z * Math.sin(a), y, z * Math.cos(a) - x * Math.sin(a)]])) }
  for (const yaw of [90, 150, -120]) {
    const { found, front, shins } = await transferred(turned(yaw)), gap = Math.abs(Math.atan2(front[0], front[2]) * 180 / Math.PI - yaw)
    assert.ok(Math.min(gap, 360 - gap) < 15, `${yaw}: ${front}`)
    assert.ok(!found.some((f: string) => /Spine|Calf/.test(f)), `${yaw}: ${found.join(', ')}`)
    assert.ok(Math.max(...shins) < 10, `${yaw}: ${shins}`)
  }
  const { front } = await transferred(turned(25)) // a small turn stays in the spine
  assert.ok(front[2] > .999, `${front}`)
})

/** The body of the photos turned around its own axis, with ears over a neck that leans forward and to the left. */
const LEAN = [.15, .9, .41]
function leaning(turned: number, cameras: number[]) {
  const a = turned * Math.PI / 180, body: Record<number, number[]> = { ...BODY, 11: [.18, .45, 0], 12: [-.18, .45, 0], 24: [-.1, 0, 0] }, ears = LEAN.map((v, i) => v * .2 + [0, .45, 0][i])
  Object.assign(body, { 0: [ears[0], ears[1] - .03, ears[2] + .1], 7: [ears[0] + .07, ears[1], ears[2]], 8: [ears[0] - .07, ears[1], ears[2]] })
  const original = { ...BODY }
  Object.assign(BODY, Object.fromEntries(Object.entries(body).map(([i, [x, y, z]]) => [i, [x * Math.cos(a) + z * Math.sin(a), y, z * Math.cos(a) - x * Math.sin(a)]])))
  try { return cameras.map(yaw => photo(yaw)) } finally { for (const i of Object.keys(BODY)) delete BODY[+i]; Object.assign(BODY, original) }
}
/** Shows a recognised pose on the built-in model and reads where the hips face and where the eyes are from the shoulders. */
const shown = (pose: any) => app.run(page => page.evaluate(pose => {
  const P = (window as any).__poseform, { B, rotate, sub, mix, unit } = (0, eval)('({ B, rotate, sub, mix, unit })')
  P.apply({ ...P.defaults(), sex: 0 }, pose)
  const front = rotate(B.Pelvis.q, [0, 0, 1]), ear = (q => rotate(q, [0, B.L_Eye.rest[1] - B.Head.rest[1], 0]))(B.Head.q)
  const ears = [0, 1, 2].map(i => B.Head.pos[i] + ear[i]), neck = unit(sub(ears, mix(B.L_UpperArm.pos, B.R_UpperArm.pos, .5)))
  const broken = P.checkPose(false, 'body').found.filter((f: any) => f.broken && /Neck|Head|Spine/.test(f.bone)).map((f: any) => `${f.bone} ${f.axis}`)
  P.history(-1, 1)
  return { yaw: Math.atan2(front[0], front[2]) * 180 / Math.PI, neck, broken }
}, pose))

test('photos from several sides turn the hips and lean the neck; one photo or the same side twice do not', async () => {
  const { pose } = await recognise(leaning(28, [0, 75, -50]))
  assert.equal(pose.depth, true)
  const a = 28 * Math.PI / 180, want = [LEAN[0] * Math.cos(a) + LEAN[2] * Math.sin(a), LEAN[1], LEAN[2] * Math.cos(a) - LEAN[0] * Math.sin(a)]
  // The head bows along with the neck: held upright it would ask the neck for more than it can do.
  const many = await shown({ ...pose, head: [Math.asin(want[2]), 0, -Math.asin(want[0])] })
  assert.ok(Math.abs(many.yaw - 28) < 6, `hips: ${many.yaw}`)
  const off = (a: number[], b: number[]) => Math.acos(a.reduce((s, v, i) => s + v * b[i], 0) / Math.hypot(...a) / Math.hypot(...b)) * 180 / Math.PI
  assert.ok(off(pose.neck, want) < 10, `measured neck: ${off(pose.neck, want)}`) // the detector here flattens depth by half
  assert.ok(off(many.neck, pose.neck) < 5, `neck of the model: ${off(many.neck, pose.neck)}`)
  const without = await shown({ ...pose, neck: undefined, head: [Math.asin(want[2]), 0, -Math.asin(want[0])] })
  assert.ok(off(without.neck, pose.neck) > 8, `without the ears: ${off(without.neck, pose.neck)}`)
  assert.deepEqual(many.broken, [])
  for (const cameras of [[0], [0, 8]]) {
    const { pose } = await recognise(leaning(28, cameras))
    assert.ok(!pose.depth && !pose.neck)
    assert.ok(Math.abs((await shown(pose)).yaw) < 1)
  }
  // A pose saved before these fields existed is shown as it was.
  const { depth, neck, ...older } = pose
  assert.ok(Math.abs((await shown(older)).yaw) < 1)
})

test('the turn of the head comes from the matrix of the face, also away from the middle of the picture', async () => {
  const heads = await app.run(page => page.evaluate(() => {
    const { headFrom, turn, axis, rotate, align, unit, X, Y, Z } = (0, eval)('({ headFrom, turn, axis, rotate, align, unit, X, Y, Z })')
    const q = turn(axis(Z, .4), turn(axis(Y, -.3), axis(X, .5)))
    return [[0, 0, -40], [12, 15, -40]].map(at => {
      // A camera that looks at the middle of the picture sees a face near the edge turned by the angle to it.
      const seen = turn(align([0, 0, -1], unit(at)), q)
      return headFrom([X, Y, Z].flatMap(v => [...rotate(seen, v), 0]).concat(at, 1))
    })
  }))
  for (const head of heads) [.5, -.3, .4].forEach((v, i) => assert.ok(Math.abs(head[i] - v) < 1e-6, `${head}`))
})

test('known camera angles are kept, and the pose is turned to match them', async () => {
  const { result, pose } = await recognise([photo(30, .5, [], 15), photo(120), photo(-90)], true, [30, 120, -90])
  assert.deepEqual(result.photos.map((p: any) => p.view.yaw), [30, 120, -90])
  assert.ok(Math.abs(result.photos[0].view.pitch - 15) < 8, `${result.photos[0].view.pitch}`)
  assert.ok(error(pose.world) < 6, `${error(pose.world)}`) // the front of the body is at yaw 0 again
  assert.deepEqual(pose.source.photos.map((p: any) => p.name), ['0.png', '1.png', '2.png'])
  assert.ok(error((await recognise([photo(90)], true, [90])).pose.world) > 0)
})

test('recognised points: raw joints, visibility and the merged pose', async () => {
  const { result } = await recognise([photo(0, .5, [15]), null, photo(80)], false), file = photoPoints(result.photos, result.joints)
  assert.deepEqual(file.photos.map(p => p.recognised), [true, false, true])
  assert.equal(file.photos[0].visibility!.left_wrist, 0); assert.ok(Math.abs(file.photos[0].landmarks!.left_shoulder[0] - .56) < 1e-6)
  assert.ok(file.merged!.left_wrist); assert.match(weakJoints(result.photos[0]), /левое запястье 0\.00/)
})

test('evaluate and picture: an exact copy has no error, a moved arm is found, proportions are apart', async () => {
  // The photo is square and the render is 3:4, so the same figure has other fractions there.
  const figure = (render: boolean, long = 1, change = (p: any[]) => p) => change(photo(0).landmarks[0].map(p => ({ ...p })))
    .map(p => ({ ...p, y: p.y > .5 ? .5 + (p.y - .5) * long : p.y })).map(p => render ? { ...p, y: .5 + (p.y - .5) * .75 } : p)
  const bent = (p: any[]) => { p[15].x = p[13].x + .1; p[15].y = p[13].y - .1; return p }
  const r = await app.run(page => page.evaluate(async ([data, original, same, long, arm]) => {
    const w = window as any, api = w.__poseform, before = w.detector, out: any = {}
    const use = (points: any) => { w.detector = async (which: string) => ({ detect: () => ({ landmarks: which === 'Pose' ? [points] : [], worldLandmarks: which === 'Pose' ? [points] : [] }) }) }
    try {
      use(original); await api.reference([{ data, mime: 'image/png', name: 'a.png' }], false)
      use(same); out.same = await api.evaluate(); out.picture = await api.picture({ mode: 'overlay', lines: true, width: 128, height: 160 })
      use(long); out.long = await api.evaluate()
      use(arm); out.arm = await api.evaluate()
    } finally { w.detector = before }
    return out
  }, [png.toString('base64'), figure(false), figure(true), figure(true, 1.3), figure(true, 1, bent)] as const))
  assert.ok(r.same.photos[0].angle < .01 && r.same.photos[0].total < .01, JSON.stringify(r.same.photos[0]))
  assert.equal(r.picture.width, 128)
  assert.ok(r.long.photos[0].total > 3 && r.long.photos[0].pose < r.long.photos[0].total / 2, JSON.stringify(r.long.photos[0])); assert.ok(r.long.proportions['бедро'] > 1.1)
  const worst = Object.entries(r.arm.photos[0].bones as Record<string, number>).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0]
  assert.equal(worst[0], 'L предплечье'); assert.ok(Math.abs(worst[1]) > 30)
  assert.match(describeEvaluation(r.arm), /L предплечье/)
})

test('match_view finds the camera of the current pose from the torso, even if a limb moved', async () => {
  const r = await app.run(page => page.evaluate(async data => {
    const w = window as any, api = w.__poseform, before = w.detector, ev = w.eval, start = api.snapshot()
    const { bones, sub, add, rotate }: any = ev('({ bones: () => B, sub, add, rotate })')
    const seen = (yaw: number, pitch: number, width: number, height: number) => {
      const B = bones(), a = yaw * Math.PI / 180, b = pitch * Math.PI / 180, middle = B.Pelvis.pos, at: any = { 0: B.Head.pos }
      for (const [s, k] of [['L', 0], ['R', 1]] as const) {
        for (const [n, i] of [['UpperArm', 11], ['Forearm', 13], ['Hand', 15], ['Thigh', 23], ['Calf', 25], ['Foot', 27]] as const) at[i + k] = B[`${s}_${n}`].pos
        at[31 + k] = add(B[s + '_Foot'].pos, rotate(B[s + '_Foot'].q, api.toeTip(s)))
      }
      const p = Array.from({ length: 33 }, (_, i) => {
        const [x, y, z] = at[i] ? sub(at[i], middle) : [0, 0, 0]
        const side = x * Math.cos(a) - z * Math.sin(a), depth = x * Math.sin(a) + z * Math.cos(a)
        return { visible: at[i] ? 1 : 0, x: side, y: y * Math.cos(b) - depth * Math.sin(b) }
      })
      const wide = height / width
      return { landmarks: [p.map(q => ({ x: .5 + q.x / 3 * wide, y: .5 - q.y / 3, z: 0, visibility: q.visible }))], worldLandmarks: [p.map(q => ({ x: q.x, y: -q.y, z: 0 }))] }
    }
    const capture = api.capture
    let view = { yaw: 0, pitch: 0 }
    try {
      api.apply({ ...api.defaults(), body: 0, hands: 0, face: 0 })
      const photo = seen(90, 12, 1, 1)
      w.detector = async (which: string) => ({ detect: () => which === 'Pose' ? photo : { landmarks: [] } })
      await api.reference([{ data, mime: 'image/png', name: 'side.png' }], false)
      api.apply({ arm_L_lift: 35, elbow_L_bend: 40 })
      const pose = api.snapshot()
      api.capture = (o: { views: { yaw: number; pitch: number }[] }) => { view = o.views[0]; return capture(o) }
      w.detector = async (which: string) => ({ detect: (image: HTMLCanvasElement) => which === 'Pose' ? seen(view.yaw, view.pitch, image.width, image.height) : { landmarks: [] } })
      const found = await api.matchView(), picture = await api.matchPicture({ width: 96, height: 128 })
      return { found, picture: { width: picture.width, height: picture.height }, same: JSON.stringify(pose) === JSON.stringify(api.snapshot()) }
    } finally { api.capture = capture; w.detector = before; api.apply(start.state, start.pose) }
  }, png.toString('base64')))
  const view = r.found.photos[0]
  assert.ok(Math.abs(view.yaw - 90) < 20, JSON.stringify(view))
  assert.ok(Math.abs(view.pitch - 12) < 12, JSON.stringify(view))
  assert.equal(r.picture.width, 192)
  assert.equal(r.same, true)
})

test('refine finds the arm and the leg of the photos, and stops when it fits', async () => {
  const r = await app.run(page => page.evaluate(async data => {
    const w = window as any, api = w.__poseform, before = w.detector, ev = w.eval, yaws = [0, 90, 180], start = api.snapshot()
    const { bones, sub, add, rotate, state }: any = ev('({ bones: () => B, sub, add, rotate, state })')
    /** What an ideal detector would see: the skeleton of the model as it is now. */
    const seen = (yaw: number, wide: number) => {
      const B = bones(), a = yaw * Math.PI / 180, middle = B.Pelvis.pos, at: any = { 0: B.Head.pos }
      for (const [s, k] of [['L', 0], ['R', 1]] as const) {
        for (const [n, i] of [['UpperArm', 11], ['Forearm', 13], ['Hand', 15], ['Thigh', 23], ['Calf', 25], ['Foot', 27]] as const) at[i + k] = B[`${s}_${n}`].pos
        at[31 + k] = add(B[s + '_Foot'].pos, rotate(B[s + '_Foot'].q, api.toeTip(s)))
      }
      const p = Array.from({ length: 33 }, (_, i) => { const [x, y, z] = at[i] ? sub(at[i], middle) : [0, 0, 0]; return { visible: at[i] ? 1 : 0, x: x * Math.cos(a) - z * Math.sin(a), y, z: x * Math.sin(a) + z * Math.cos(a) } })
      return { landmarks: [p.map(q => ({ x: .5 + q.x / 3 * wide, y: .5 - q.y / 3, z: 0, visibility: q.visible }))], worldLandmarks: [p.map(q => ({ x: q.x, y: -q.y, z: -q.z }))] }
    }
    const use = (next: () => any) => { w.detector = async (which: string) => ({ detect: () => which === 'Pose' ? next() : { landmarks: [] } }) }
    const angles = () => Object.fromEntries([['UpperArm', 'Forearm'], ['Forearm', 'Hand'], ['Thigh', 'Calf'], ['Calf', 'Foot']].map(([a, b]) => { const v = sub(bones()['L_' + b].pos, bones()['L_' + a].pos), n = Math.hypot(...v as number[]); return [a, v.map((x: number) => x / n)] }))
    try {
      api.apply({ ...api.defaults(), body: 0, hands: 0, face: 0 }); const plain = { ...state }
      api.apply({ arm_L_forward: 25, elbow_L_bend: 40, thigh_L_lift: 20, knee_L_bend: 30, foot_L_turn: 25 })
      const truth = angles(), photos = yaws.map(y => seen(y, 1))
      let i = photos.length; use(() => photos[--i])
      await api.reference(yaws.map((_, k) => ({ data, mime: 'image/png', name: k + '.png' })), false, yaws)
      api.apply(plain)
      let k = 0; use(() => seen(yaws[k++ % yaws.length], 4 / 3))
      const arm = await api.refine('arm', ['L']); k = 0
      const leg = await api.refine('leg', ['L']); k = 0
      const got = angles(), turn = state.foot_L_turn, errors = arm.error
      // A repeated call may still gain a little, then it must stop.
      let again
      for (let n = 0; n < 5; n++) { k = 0; again = await api.refine('arm', ['L']); if (!again.better) break; errors.push(again.error[1]) }
      return { truth, got, turn, arm, leg, again, errors }
    } finally { w.detector = before; api.apply(start.state, start.pose) }
  }, png.toString('base64')))
  assert.ok(r.arm.better && r.leg.better, JSON.stringify([r.arm.error, r.leg.error]))
  for (const [k, v] of Object.entries(r.truth as Record<string, number[]>)) {
    const off = Math.acos(Math.min(1, v.reduce((s, x, i) => s + x * r.got[k][i], 0))) * 180 / Math.PI
    assert.ok(off < 8, `${k}: ${off}`) // the search prefers small changes, so it stops a little short
  }
  assert.ok(Math.abs(r.turn - 25) < 10, `${r.turn}`)
  assert.ok(r.errors.every((e: number, i: number) => !i || e < r.errors[i - 1]), String(r.errors)); assert.equal(r.again.better, false); assert.deepEqual(r.again.changed, {})
  assert.match(describeRefined(r.arm), /L плечо .* → /); assert.match(describeRefined(r.again), /поза не изменена/)
})

test('a joint hidden on one photo is taken from another', async () => {
  const { pose } = await recognise([photo(0, .5, [15, 17, 19]), photo(70), photo(-60)])
  assert.ok(error(pose.world) < 8, `${error(pose.world)}`)
})

test('a photo without a person is skipped and reported; without any, nothing changes', async () => {
  const some = await recognise([photo(0), null])
  assert.deepEqual(some.result.photos.map((p: any) => p.recognised), [true, false]); assert.ok(some.changed)
  const none = await recognise([null, null])
  assert.equal(none.result.transferred, false); assert.equal(none.changed, false)
  const look = await recognise([photo(0), photo(90)], false)
  assert.equal(look.result.transferred, false); assert.equal(look.changed, false)
})

test('a face and a hand too small for the whole photo are found on an enlarged part', async () => {
  const r = await app.run(page => page.evaluate(async ([data, pose]) => {
    const w = window as any, original = w.detector, at = (x: number, y: number) => ({ x, y, z: 0 })
    // Both are missed on the photo itself, which is 2×2 here, and found in the middle of any enlarged part.
    w.detector = async (which: string) => ({ detect: (image: HTMLCanvasElement) => which === 'Pose' ? pose : image.width < 700 ? { landmarks: [], worldLandmarks: [], faceLandmarks: [] }
      : which === 'Hand' ? { landmarks: [Array(21).fill(at(.5, .5))], worldLandmarks: [Array.from({ length: 21 }, (_, i) => at((i % 4) * .03 + .01 * i, i * i * .001))] }
      : { faceLandmarks: [Array.from({ length: 478 }, (_, i) => i === 33 ? at(.4, .45) : i === 263 ? at(.6, .45) : i === 152 ? at(.5, .7) : at(.5, .5))], faceBlendshapes: [{ categories: [{ categoryName: 'jawOpen', score: .7 }] }] } })
    try {
      await w.__poseform.reference([{ data, mime: 'image/png', name: 'a.png' }], true)
      const { left, left2, right2, points, expr, face } = w.__poseform.snapshot().pose
      w.__poseform.history(-1, 1)
      return { left: !!left, left2, right2, points, expr, face }
    } finally { w.detector = original }
  }, [png.toString('base64'), photo(0)] as const))
  assert.equal(r.expr.jawOpen, .7)
  assert.equal(r.face.length, 478)
  const near = (a: number[], b: number[]) => a.slice(0, 2).forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-6, `${a} ${b}`))
  near(r.left2[0], r.points[15]); near(r.right2[0], r.points[16]) // mapped back to the whole photo
})

test('photo brows move the inner, middle and outer bones separately', async () => {
  const moved = await app.run(page => page.evaluate(() => {
    const api = (window as any).__poseform, saved = api.snapshot()
    const height = (expr: object) => {
      api.apply({ face: 100 }, { expr, points: {}, aspect: 1 })
      const bones = JSON.parse(api.exportJson()).bones
      return ['L_InBrow', 'L_MidBrow', 'L_OutBrow', 'R_OutBrow'].map(name => bones.find((b: { name: string }) => b.name === name).position[1])
    }
    try {
      const rest = height({}), outer = height({ browOuterUpLeft: 1 }), inner = height({ browInnerUp: 1 })
      return { outer: outer.map((y: number, i: number) => y - rest[i]), inner: inner.map((y: number, i: number) => y - rest[i]) }
    } finally { api.apply(saved.state, saved.pose) }
  }))
  assert.ok(moved.outer[2] > .008, `outer ${moved.outer}`)
  assert.ok(moved.outer[1] > .003 && moved.outer[1] < moved.outer[2], `middle ${moved.outer}`)
  assert.ok(Math.abs(moved.outer[0]) < .001 && Math.abs(moved.outer[3]) < .001, `other bones ${moved.outer}`)
  assert.ok(moved.inner[0] > .008 && moved.inner[1] > .003 && Math.abs(moved.inner[2]) < .001, `inner ${moved.inner}`)
})

test('load_reference checks every file before starting', async () => {
  const r = await s.call('load_reference', { path: ['a.jpg', 'b.gif'] })
  assert.equal(r.error, true); assert.match(r.text, /b\.gif: нужен JPG/)
  const y = await s.call('load_reference', { path: ['a.jpg', 'b.jpg'], yaws: [0] })
  assert.equal(y.error, true); assert.match(y.text, /Углов 1, а фото 2/)
})

test('eyes that look apart are an error of the detector: the gaze comes from another photo or stays straight', async () => {
  const gaze = (faces: Record<string, number>[]) => app.run(page => page.evaluate(async ([data, faces, body]) => {
    const w = window as any, original = w.detector, at = (x: number, y: number) => ({ x, y, z: 0 })
    let next = faces.length, pose = faces.length // photos are read from last to first
    w.detector = async (which: string) => ({ detect: () => which === 'Pose' ? body[--pose] : which === 'Hand' ? { landmarks: [] }
      : { faceLandmarks: [Array.from({ length: 478 }, (_, i) => i === 33 ? at(.4, .45) : i === 263 ? at(.6, .45) : i === 152 ? at(.5, .7) : at(.5, .5))],
        faceBlendshapes: [{ categories: Object.entries(faces[--next]).map(([categoryName, score]) => ({ categoryName, score })) }] } })
    try {
      await w.__poseform.reference(faces.map((_, i) => ({ data, mime: 'image/png', name: `${i}.png` })), true)
      const { expr } = w.__poseform.snapshot().pose
      w.__poseform.history(-1, 1)
      return expr
    } finally { w.detector = original }
  }, [png.toString('base64'), faces, [photo(0), photo(40)]] as const))
  const apart = { jawOpen: .7, eyeLookDownLeft: .89, eyeLookUpRight: .84, eyeLookOutLeft: .3, eyeLookOutRight: .86 }, aside = { jawOpen: .1, eyeLookOutLeft: .5, eyeLookInRight: .5 }, crossed = { eyeLookInLeft: .8, eyeLookInRight: .8 }
  assert.deepEqual(await gaze([apart]), { jawOpen: .7 })
  assert.deepEqual(await gaze([apart, aside]), { jawOpen: .7, eyeLookOutLeft: .5, eyeLookInRight: .5 })
  assert.deepEqual(await gaze([aside, apart]), aside)
  assert.deepEqual(await gaze([crossed]), crossed)
})

test('the core in Node gives the same pose and checks as the page', async () => {
  const core = await createCore(), ids = Object.entries(core.ranges)
  let seed = 7
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
  // Few controls at once, then many: single joints and stacked turns.
  // Intersections take seconds and follow from the vertices, so one calm and one extreme pose are enough for them.
  const cases = Array.from({ length: 24 }, (_, i) => ({ example: i % 3 > 0, hits: i === 1 || i === 13, values: Object.fromEntries([['mirror', i % 2 > 0],
    ...ids.filter(() => random() < (i < 12 ? .05 : .6)).map(([id, [min, max]]) => [id, min + (max - min) * random()])]) as Record<string, number | boolean> }))
  // Poses of photos, as recognised and from finished bones, which a moved root forces.
  const read = async (name: string) => JSON.parse(await readFile(new URL(`../poses/${name}.json`, import.meta.url), 'utf8'))
  const files: any[] = []
  for (const name of ['red-dress', 'hand-on-hip', 'poseink']) for (const extra of [{}, { mirror: true, body: 70, face: 60, mouth__smile: 40 }, { root__y: 150 }]) {
    const { state, pose, bones } = await read(name)
    files.push({ state: { ...state, ...extra }, pose, bones })
  }
  // The page keeps its state in top-level bindings, which only a script in the page can reach.
  // One pose at a time: the vertices of all of them together take a gigabyte.
  const onPage = (script: string): Promise<any> => app.run(page => page.evaluate(`(() => {
    const saved = __poseform.snapshot()
    try { ${script} } finally { Object.assign(state, saved.state); pose = saved.pose; render() }
  })()`))
  /** Numbers may differ in the last digits between two versions of V8, everything else must be equal. */
  const same = (a: any, b: any, path: string): void => {
    if (typeof a === 'number' && typeof b === 'number') return assert.ok(Object.is(a, b) || Math.abs(a - b) < 1e-5, `${path}: ${a} ${b}`)
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return assert.equal(a, b, path)
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), path)
    for (const key of Object.keys(a)) same(a[key], b[key], `${path}.${key}`)
  }
  for (const [i, { example, hits, values }] of cases.entries()) {
    const { vertices, ...page } = await onPage(`
      Object.assign(state, defaults, ${JSON.stringify(values)}, { sex: 0 }); pose = ${example} ? structuredClone(demoData) : null
      drawData = solve()
      return { bones: __pose.bones(), vertices: [...drawData],
        check: __poseform.checkPose(true), feet: __poseform.footContact(), hits: ${hits} && __poseform.intersections() }`)
    core.reset({ example }); core.set(values)
    const own = core.vertices()
    assert.equal(own.length, vertices.length)
    const wrong = own.findIndex((v, k) => !(Math.abs(v - vertices[k]) < 1e-5))
    assert.equal(wrong, -1, `case ${i}: vertices[${wrong}]: ${own[wrong]} ${vertices[wrong]}`)
    same({ bones: core.bones(), check: core.checkPose(true), feet: core.footContact(), hits: hits && core.intersections() }, page, `case ${i}`)
  }
  const differs: number[] = []
  for (const [i, file] of files.entries()) {
    const page = await onPage(`
      const file = ${JSON.stringify(file)}
      Object.assign(state, defaults); pose = null
      const next = __pose.fromFile({ ...defaults, ...file.state }, file.pose, file.bones, 0)
      Object.assign(state, next.state); pose = next.pose
      drawData = solve()
      return { differs: next.differs, file: JSON.parse(__poseform.exportJson()), check: __poseform.checkPose(true), feet: __poseform.footContact() }`)
    core.reset({ example: false })
    same({ differs: core.load(file), file: core.file(), check: core.checkPose(true), feet: core.footContact() }, page, `file ${i}`)
    differs.push(page.differs)
  }
  assert.ok(differs.some(d => d > 0) && differs.includes(0))
})
