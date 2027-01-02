// A set of known poses with the verdict each must get from evaluatePose(). It guards the limits of the checks:
// a limit made stricter shows up on the good poses, one made looser on the broken ones.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCore } from '../src/core.ts'

const core = await createCore()
type Values = Record<string, number>
/** feet: how the left and the right foot stand. problems: all that must be found, in any order. */
interface Case { values: Values; feet?: [string, string]; problems?: string[] }

const SITTING = { thigh_both_lift: 88, knee_both_bend: 88 }
const HAND_BY_HIP = { arm_R_lift: 1, arm_R_forward: -34, arm_R_roll: 48, elbow_R_bend: 103, elbow_R_twist: -31, palm_R_bend: -56, palm_R_side: 16 }

// Every control is added to the rest pose; _both_ sets the left and the right one. All of these were looked at on renders.
const GOOD: Record<string, Case> = {
  'at rest': { values: {} },
  'arms down': { values: { arm_both_lift: -30 } },
  'arms raised': { values: { arm_both_lift: 110 } },
  'arms forward, elbows bent': { values: { arm_both_forward: 40, elbow_both_bend: 70 } },
  'arms behind the back': { values: { arm_both_lift: -30, arm_both_forward: -50 } },
  'fists': { values: { palm_both_curl: 80 } },
  'a hand by the hip': { values: HAND_BY_HIP },
  'a hand on the chest': { values: { arm_R_lift: -42, arm_R_forward: 50, arm_R_roll: 75, elbow_R_bend: 114, elbow_R_twist: -21, palm_R_bend: 24, palm_R_side: 23 }, problems: ['warning R_ShoulderTwist twist'] },
  'a hand at the cheek': { values: { arm_L_lift: -35, arm_R_lift: -91, arm_R_forward: 83, arm_R_roll: 65, elbow_R_bend: 131, elbow_R_twist: 17, palm_R_bend: -25, palm_R_side: 43 } },
  'contrapposto': { values: { ...HAND_BY_HIP, hips__z: 6, lower__z: -7, thigh_L_side: -6, thigh_R_side: 6, thigh_R_lift: 18, knee_R_bend: 32 }, feet: ['sole', 'toe'] },
  'a step': { values: { thigh_L_lift: 25, knee_L_bend: 10, thigh_R_lift: -20, knee_R_bend: 10, foot_R_flex: -20 }, feet: ['air', 'toe'] },
  'on one leg': { values: { thigh_L_lift: 80, knee_L_bend: 90 }, feet: ['air', 'sole'] },
  'on tiptoe': { values: { foot_both_flex: -40, toes_both_flex: 40 }, feet: ['toe', 'toe'] },
  'a squat': { values: { thigh_both_lift: 100, knee_both_bend: 120, foot_both_flex: 25, lower__x: 20, arm_both_forward: 70 } },
  'legs together': { values: { thigh_both_side: -3 } },
  'sitting': { values: SITTING },
  'a bow': { values: { hips__x: 30, lower__x: 25, middle__x: 20, chest__x: 15, thigh_both_lift: 30 } },
  'lying on the back': { values: { root__x: -90 }, feet: ['air', 'air'] },
  'a look over the shoulder and a smile': { values: { neck__y: 30, head__y: 35, mouth__smile: 60, brow_both_lift: 40 } },
  // Not wrong, but worth a look.
  'a shoulder raised to the ear': { values: { collar_R_lift: 40 }, problems: ['warning R_Clavicle side'] },
  'a foot just above the floor': { values: { thigh_L_lift: 12, knee_L_bend: 12 }, feet: ['air', 'sole'], problems: ['warning L_Foot above the floor'] },
}

const BROKEN: Record<string, Case> = {
  'a knee bent forwards': { values: { knee_L_bend: -40 }, feet: ['air', 'sole'], problems: ['error L_Calf flex'] },
  'a knee bent sideways': { values: { knee_R_bend: 30, knee_R_side: 30 }, feet: ['sole', 'air'], problems: ['error R_Calf side'] },
  'an elbow bent backwards': { values: { elbow_L_bend: -45 }, problems: ['error L_Forearm flex'] },
  'a hand turned around the wrist': { values: { palm_R_twist: 100 }, problems: ['error R_Hand twist'] },
  'a finger bent backwards': { values: { Mid_R_middle: -70 }, problems: ['error R_Mid1 flex'] },
  'a finger turned around itself': { values: { Index_L_twist: 45 }, problems: ['error L_Index0 twist'] },
  'an arm twisted in the shoulder': { values: { arm_L_roll: 80 }, problems: ['error L_ShoulderTwist twist'] },
  'an arm pulled far behind the back': { values: { arm_R_forward: -120 }, problems: ['error R_UpperArm back'] },
  'a thumb turned around itself': { values: { Thumb_L_twist: 100 }, problems: ['error L_Thumb0 twist'] },
  'a thumb bent backwards': { values: { Thumb_R_middle: -70 }, problems: ['error R_Thumb1 flex'] },
  'a head turned backwards': { values: { head__y: 110 }, problems: ['error Head twist'] },
  'a back folded backwards': { values: { lower__x: -60 }, problems: ['error Spine0 flex'] },
  'a broken eyebrow': { values: { brow_L_middle: 100, brow_L_inner: -100, brow_L_outer: -100 }, problems: ['error L_MidBrow kink'] },
  'an arm inside the body': { values: { arm_R_lift: -60 }, problems: ['error R кисть in тело или одежда', 'error R предплечье in тело или одежда'] },
  'a shin through the other leg': { values: { hips__z: -6, lower__z: 8, chest__z: 4, thigh_both_side: -6, thigh_R_lift: 18, knee_R_bend: 32 }, feet: ['sole', 'air'], problems: ['error L голень и стопа in другая нога'] },
  'thighs through each other': { values: { thigh_both_side: -18 }, problems: ['error L бедро in другая нога'] },
  'two faults at once': { values: { ...SITTING, elbow_L_bend: -45, palm_R_twist: 100 }, problems: ['error L_Forearm flex', 'error R_Hand twist'] },
}

/** Wrong poses that the checks do not see yet. When one is caught, move it to BROKEN. */
const MISSED: Record<string, { values: Values; why: string }> = {
  'an arm thrown over the back': { values: { arm_R_forward: -150 }, why: 'past the back the arm points forwards again, and how far it crosses the body is not checked' },
}

const both = (values: Values) => Object.fromEntries(Object.entries(values).flatMap(([id, v]) => id.includes('_both_') ? ['L', 'R'].map(s => [id.replace('_both_', `_${s}_`), v]) : [[id, v]]))
const swap = (name: string) => name.replace(/(^|[ _])([LR])(?=[_ ])/, (_, a, s) => a + (s === 'L' ? 'R' : 'L'))
const put = (values: Values) => { core.reset({ example: false }); core.set(values) }
/** Only the joints and the face, which is several times faster than all the checks. */
const joints = (values: Values): string[] => { put(values); return core.checkPose().found.map((f: any) => `${f.broken ? 'error' : 'warning'} ${f.bone} ${f.axis}`).sort() }
/** The same pose seen in a mirror: the sides change places, turns and tilts of the middle of the body change sign. */
const mirrored = (values: Values) => Object.fromEntries(Object.entries(both(values)).map(([id, v]) => [swap(id), /__[yz]$/.test(id) ? -v : v]))

function show(values: Values) {
  put(values)
  const { valid, problems } = core.evaluatePose()
  return { valid, feet: core.footContact().feet.map((f: any) => f.stance), problems: problems.map(p => `${p.severity} ` + (p.about === 'joint' ? `${p.issue.bone} ${p.issue.axis}`
    : p.about === 'seat' ? 'Pelvis above the floor' : p.about === 'clash' ? `${p.clash.part} in ${p.clash.into}` : `${p.foot.side}_Foot above the floor`)).sort(), issues: problems.flatMap(p => p.about === 'joint' ? [p.issue] : []) }
}

for (const [kind, cases, valid] of [['good', GOOD, true], ['broken', BROKEN, false]] as const) for (const [name, { values, feet = ['sole', 'sole'], problems = [] }] of Object.entries(cases)) {
  test(`${kind}: ${name}`, () => {
    const { issues, ...found } = show(both(values))
    assert.deepEqual(found, { valid, feet, problems: [...problems].sort() })
    // The advice is worth something only if it works, for all the joints together.
    const fixes = Object.fromEntries(issues.flatMap(i => i.fix ? [[i.fix.id, i.fix.value]] : []))
    if (issues.length) assert.deepEqual(joints({ ...both(values), ...fixes }), [])
    // The clothes are not symmetric, so only the joints must be the same in a mirror.
    assert.deepEqual(joints(mirrored(values)), problems.filter(p => / (flex|side|twist|back|kink)$/.test(p)).map(swap).sort())
  })
}

for (const [name, { values, why }] of Object.entries(MISSED)) test(`missed: ${name}`, { todo: why }, () => { assert.equal(show(both(values)).valid, false) })
