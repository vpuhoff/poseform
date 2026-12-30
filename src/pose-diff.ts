// What differs between two poses shown on the same model.
import { partOf, type Bone } from './parts.ts'

export interface Shown { state: Record<string, number | boolean>; bones: Bone[] }

const TITLES: Record<string, string> = {
  ROOT_bind: 'поворот всего тела', Pelvis: 'таз', Spine0: 'поясница', Spine1: 'спина', Spine2: 'грудь', Neck: 'шея', Head: 'голова',
  Clavicle: 'ключица', UpperArm: 'плечо', Forearm: 'локоть', Hand: 'запястье', Thigh: 'бедро', Calf: 'колено', Foot: 'лодыжка', Toe: 'пальцы стопы',
}
const ENDS = ['Pelvis', 'Head', 'L_Hand', 'R_Hand', 'L_Foot', 'R_Foot']
const VIEW = ['sex', 'texture', 'bones']
const FINGER = /_(Thumb|Index|Mid|Ring|Pinky)\d$/
const plain = (name: string) => name.replace(/^[LR]_/, '')

const times = ([ax, ay, az, aw]: number[], [bx, by, bz, bw]: number[]) =>
  [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz]
const inverse = ([x, y, z, w]: number[]) => [-x, -y, -z, w]
/** Rotation against the parent, so that a turned body does not count as a change of every joint. */
const local = (bones: Bone[], b: Bone) => b.parent >= 0 ? times(inverse(bones[b.parent].rotation), b.rotation) : b.rotation
function angle(a: number[], b: number[]) {
  const q = times(inverse(a), b)
  return 2 * Math.atan2(Math.hypot(q[0], q[1], q[2]), Math.abs(q[3])) * 180 / Math.PI
}

export function diffPoses(a: Shown, b: Shown) {
  const controls = Object.keys({ ...a.state, ...b.state }).filter(id => !VIEW.includes(id) && a.state[id] !== b.state[id]).map(id => ({ id, from: a.state[id], to: b.state[id] }))
  const other = new Map(b.bones.map(x => [x.name, x]))
  const pairs = a.bones.flatMap(x => { const y = other.get(x.name); return y ? [{ name: x.name, turned: angle(local(a.bones, x), local(b.bones, y)), x, y }] : [] })
  const joints = pairs.filter(p => TITLES[plain(p.name)]).map(p => ({ name: p.name, title: TITLES[plain(p.name)], turned: p.turned })).sort((p, q) => q.turned - p.turned)
  const fingers = (['L', 'R'] as const).map(side => ({ side, turned: Math.max(0, ...pairs.filter(p => p.name.startsWith(side) && FINGER.test(p.name)).map(p => p.turned)) }))
  const face = pairs.filter(p => partOf(a.bones, p.name) === 'face').map(p => ({ name: p.name, turned: p.turned,
    moved: p.x.offset && p.y.offset ? Math.hypot(...p.x.offset.map((v, i) => v - p.y.offset![i])) * 1000 : 0 }))
  const ends = ENDS.flatMap(name => {
    const p = pairs.find(p => p.name === name)
    return p?.x.position && p.y.position ? [{ name, way: p.y.position.map((v, i) => (v - p.x.position![i]) * 100) }] : []
  })
  return { controls, joints, fingers, face, ends }
}

const more = (all: number, shown: number) => all > shown ? `, и ещё ${all - shown}` : ''

/** Below these a difference is rounding: degrees, centimetres, millimetres. */
const LEAST = { turn: 1, way: .5, face: .5 }

export function describeDiff(d: ReturnType<typeof diffPoses>) {
  const lines: string[] = []
  const joints = d.joints.filter(j => j.turned >= LEAST.turn), ends = d.ends.filter(e => Math.hypot(...e.way) >= LEAST.way)
  const fingers = d.fingers.filter(f => f.turned >= LEAST.turn), face = d.face.filter(f => f.moved >= LEAST.face || f.turned >= LEAST.turn)
  if (joints.length) lines.push(`Суставы, поворот относительно соседней кости: ${joints.map(j => `${j.name} (${j.title}) ${Math.round(j.turned)}°`).join(', ')}.`)
  if (fingers.length) lines.push(`Пальцы, наибольший поворот сустава: ${fingers.map(f => `${f.side} ${Math.round(f.turned)}°`).join(', ')}.`)
  if (face.length) {
    const top = face.sort((p, q) => Math.max(q.moved, q.turned) - Math.max(p.moved, p.turned)).slice(0, 8)
    lines.push(`Лицо: ${top.map(f => `${f.name} ${[f.moved >= LEAST.face && `${f.moved.toFixed(1)} мм`, f.turned >= LEAST.turn && `${Math.round(f.turned)}°`].filter(Boolean).join(' и ')}`).join(', ')}${more(face.length, top.length)}.`)
  }
  if (ends.length) lines.push(`Сдвиг от A к B в см (x — вправо на виде front, y — вверх, z — к камере front): ${ends.map(e => `${e.name} (${e.way.map(v => Math.round(v * 10) / 10 || 0).join(', ')})`).join(', ')}.`)
  if (!lines.length) lines.push('Позы совпадают.')
  if (d.controls.length) {
    const shown = d.controls.slice(0, 30)
    lines.push(`Регуляторы A → B: ${shown.map(c => `${c.id} ${c.from} → ${c.to}`).join(', ')}${more(d.controls.length, shown.length)}.`)
  } else if (joints.length || fingers.length || face.length || ends.length) lines.push('Регуляторы одинаковы: различается базовая поза.')
  return lines.join('\n')
}
