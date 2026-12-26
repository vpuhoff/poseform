// Turns the numbers of the pose into short text for the agent.
type V = number[]
export type Skeleton = Record<string, { at: V; front: V; side: V; up: V }>
export interface Effect { id: string; label: string; unit: string; value: number; joint: string; moved: V }
export interface RawPhoto {
  name: string; recognised: boolean; view?: { yaw: number; pitch: number; mismatch: number } | null
  size?: number[]; landmarks?: V[]; visibility?: number[]; world?: V[]
  hands?: { left?: V[]; right?: V[]; leftWorld?: V[]; rightWorld?: V[] }; expression?: Record<string, number>; head?: V
}

const DEG = 180 / Math.PI, sub = (a: V, b: V) => a.map((v, i) => v - b[i]), dot = (a: V, b: V) => a.reduce((s, v, i) => s + v * b[i], 0)
const unit = (a: V) => a.map(v => v / (Math.hypot(...a) || 1)), deg = (v: number) => `${Math.round(v * DEG) || 0}°`
const cm = (at: V) => `(${at.map(v => Math.round(v * 100) || 0).join(', ')})`

/** Which joint shows best what the controls of a body part do; the second one is for controls that turn in place. */
export const ENDS: Record<string, [string, string?]> = {
  root: ['CAS_NoseTip'], hips: ['CAS_NoseTip'], lower: ['CAS_NoseTip'], middle: ['CAS_NoseTip'], chest: ['CAS_NoseTip'], neck: ['CAS_NoseTip'], head: ['CAS_NoseTip'],
  collar: ['Hand'], arm: ['Hand'], elbow: ['Hand', 'Thumb2'], palm: ['Mid2', 'Thumb2'],
  Thumb: ['Thumb2'], Index: ['Index2'], Mid: ['Mid2'], Ring: ['Ring2'], Pinky: ['Pinky2'],
  thigh: ['Foot', 'Toe'], knee: ['Foot', 'Toe'], foot: ['Toe'],
}

const LIMBS = [['UpperArm', 'Forearm', 'плечо'], ['Forearm', 'Hand', 'предплечье'], ['Hand', 'Mid0', 'кисть'], ['Thigh', 'Calf', 'бедро'], ['Calf', 'Foot', 'голень'], ['Foot', 'Toe', 'стопа']]
const BENDS: Record<string, [string, string]> = { Forearm: ['UpperArm', 'локоть'], Hand: ['Forearm', 'запястье'], Calf: ['Thigh', 'колено'] }
const FINGERS = ['Thumb', 'Index', 'Mid', 'Ring', 'Pinky']

function direction(v: V) {
  const [x, y, z] = unit(v), tilt = Math.asin(Math.max(-1, Math.min(1, y)))
  return Math.abs(tilt * DEG) > 85 ? `вертикально ${y > 0 ? 'вверх' : 'вниз'}` : `азимут ${deg(Math.atan2(x, z))}, наклон ${deg(tilt)}`
}

export function describePose(s: Skeleton, fingers = false) {
  const lines = ['Координаты в сантиметрах: x — вправо на виде front, y — вверх от пола, z — к камере front.',
    'Азимут: 0 — к камере front, 90 — вправо на этом виде. Наклон: 90 — вверх, −90 — вниз.', '']
  for (const [bone, title] of [['Pelvis', 'таз'], ['Spine2', 'грудь'], ['Head', 'голова']]) {
    const b = s[bone], roll = Math.atan2(b.side[1], b.up[1])
    lines.push(`${bone} (${title}): ${cm(b.at)}, смотрит: ${direction(b.front)}, завал вбок ${deg(roll)}`)
  }
  for (const side of ['L', 'R']) {
    const along = (bone: string) => { const next = LIMBS.find(l => l[0] === bone)![1]; return unit(sub(s[`${side}_${next}`].at, s[`${side}_${bone}`].at)) }
    lines.push('')
    for (const [bone, , title] of LIMBS) {
      const bend = BENDS[bone]
      if (bone === 'Foot') { lines.push(`${side}_Foot (стопа): ${cm(s[`${side}_Foot`].at)}, носок смотрит: ${direction(s[`${side}_Foot`].front)} (0 — подошва параллельна полу)`); continue }
      lines.push(`${side}_${bone} (${title}): ${cm(s[`${side}_${bone}`].at)}, ${direction(along(bone))}${bend ? `, ${bend[1]} согнут на ${deg(Math.acos(Math.max(-1, Math.min(1, dot(along(bone), along(bend[0]))))))}` : ''}`)
    }
    if (fingers) for (const f of FINGERS) lines.push(`${side}_${f}: ${[0, 1, 2].map(i => cm(s[`${side}_${f}${i}`].at)).join(' → ')}`)
  }
  return lines.join('\n')
}

const JOINTS: Record<string, string> = { Hand: 'кисть', Thumb2: 'большой палец', Mid2: 'кончик пальцев', Foot: 'стопа', Toe: 'носок', Head: 'голова', CAS_NoseTip: 'нос' }
export function describeEffects(list: Effect[]) {
  const words = [['к левому боку модели', 'к правому боку модели'], ['вверх', 'вниз'], ['вперёд', 'назад']]
  return ['Что даст +10 сейчас, в сантиметрах; стороны считаются от груди модели. Минус действует примерно наоборот, на больших углах направление меняется.', ...list.map(e => {
    const parts = e.moved.map((v, i) => ({ v: Math.abs(v * 100), word: words[i][v > 0 ? 0 : 1] })).filter(p => p.v >= .3).sort((a, b) => b.v - a.v)
    const joint = e.joint.replace(/^[LR]_/, '')
    return `${e.id} (${e.label}, сейчас ${e.value}): ${JOINTS[joint] ?? 'кончик пальца'} ${parts.length ? parts.map(p => `${p.word} ${p.v.toFixed(1)}`).join(', ') : 'почти не сдвигается'}`
  })].join('\n')
}

/** MediaPipe joints. */
const NAMES = ['nose', 'left_eye_inner', 'left_eye', 'left_eye_outer', 'right_eye_inner', 'right_eye', 'right_eye_outer', 'left_ear', 'right_ear', 'mouth_left', 'mouth_right',
  ...['shoulder', 'elbow', 'wrist', 'pinky', 'index', 'thumb', 'hip', 'knee', 'ankle', 'heel', 'foot_index'].flatMap(n => [`left_${n}`, `right_${n}`])]
const MAIN: Record<number, string> = { 11: 'левое плечо', 12: 'правое плечо', 13: 'левый локоть', 14: 'правый локоть', 15: 'левое запястье', 16: 'правое запястье', 23: 'левое бедро', 24: 'правое бедро',
  25: 'левое колено', 26: 'правое колено', 27: 'левая лодыжка', 28: 'правая лодыжка', 31: 'левый носок', 32: 'правый носок' }

export function weakJoints({ visibility }: RawPhoto) {
  const weak = visibility ? Object.entries(MAIN).filter(([i]) => visibility[+i] < .5) : []
  return weak.length ? `. Плохо видно: ${weak.map(([i, n]) => `${n} ${visibility![+i].toFixed(2)}`).join(', ')}` : ''
}

export function photoPoints(photos: RawPhoto[], joints?: V[]) {
  const named = (list?: V[]) => list && Object.fromEntries(NAMES.map((n, i) => [n, list[i]]))
  return {
    about: 'landmarks и hands.left/right: доли ширины и высоты фото, y вниз. world, hands.*World и merged: метры, x вправо и y вниз на фото, z от камеры. visibility: 0..1. merged — общая поза по всем фото, она повёрнута по первому фото и стоит вертикально.',
    photos: photos.map(({ name, recognised, view, size, landmarks, visibility, world, hands, expression, head }) => recognised
      ? { name, recognised, view, size, landmarks: named(landmarks), visibility: visibility && Object.fromEntries(NAMES.map((n, i) => [n, visibility[i]])), world: named(world), hands, expression, head }
      : { name, recognised }),
    merged: photos.length > 1 && joints ? Object.fromEntries(NAMES.map((n, i) => [n, joints[i]] as const).filter(([, p]) => p?.some(v => v))) : undefined,
  }
}
