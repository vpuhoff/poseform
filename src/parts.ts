/** Bone groups for partial pose loads: body, hands, head, face. */
export const PARTS = ['body', 'hands', 'head', 'face'] as const
export type Part = typeof PARTS[number]

export type Bone = {
  name: string
  parent: number
  rotation: number[]
  position?: number[]
  rest?: number[]
  offset?: number[]
}

export type PoseFile = {
  state: Record<string, number | boolean>
  pose: { bones?: Record<string, number[]>; source?: { file?: string; photos?: { name: string; yaw?: number; pitch?: number }[] } } | null
  bones: Bone[]
  axes?: string
}

const HAND = /^(L|R)_(Hand|Thumb[0-2]|Index[0-2]|Mid[0-2]|Ring[0-2]|Pinky[0-2])$/

export function partOf(bones: Bone[], name: string): Part {
  if (name === 'Head') return 'head'
  if (HAND.test(name)) return 'hands'
  const byName = new Map(bones.map((b, i) => [b.name, i]))
  let i = byName.get(name)
  while (i !== undefined && i >= 0) {
    if (bones[i].name === 'Head') return 'face'
    if (HAND.test(bones[i].name)) return 'hands'
    i = bones[i].parent
  }
  return 'body'
}

export function keepExcept(parts: Part[]): Part[] {
  return PARTS.filter(p => !parts.includes(p))
}

const inverse = ([x, y, z, w]: number[]) => [-x, -y, -z, w]
/** The rotation b followed by a. */
function turn([ax, ay, az, aw]: number[], [bx, by, bz, bw]: number[]) {
  const q = [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz]
  const n = Math.hypot(...q) || 1
  return q.map(v => v / n)
}
function rotate([x, y, z, w]: number[], [a, b, c]: number[]) {
  const u = 2 * (y * c - z * b), v = 2 * (z * a - x * c), t = 2 * (x * b - y * a)
  return [a + w * u + y * t - z * v, b + w * v + z * u - x * t, c + w * t + x * v - y * u]
}

/** Incoming pose, with the listed parts taken from the pose that was already on screen. */
export function mergeParts(incoming: PoseFile, kept: PoseFile, keep: Part[]): PoseFile {
  if (!incoming.bones.length) throw new Error('В новой позе нет костей для частичной загрузки')
  if (!kept.bones.length) throw new Error('Текущая поза ещё не записана костями: сначала загрузите или сохраните её')
  const keepSet = new Set(keep)
  const keptBy = new Map(kept.bones.map(b => [b.name, b]))
  const bones: Bone[] = incoming.bones.map(bone => {
    const src = keepSet.has(partOf(incoming.bones, bone.name)) ? keptBy.get(bone.name) ?? bone : bone
    return { ...bone, rotation: src.rotation, position: src.position ?? bone.position, rest: src.rest ?? bone.rest, offset: src.offset ?? bone.offset }
  })
  // Rotations and positions in a file are absolute. A part put on a bone of the other pose must turn and move with it:
  // the face with the head, and a hand with the forearm, so that the wrist stays bent as it was.
  const follow = (part: Part, base: Part, anchor: string, own: (name: string) => boolean = () => true) => {
    if (keepSet.has(part) === keepSet.has(base)) return
    const to = bones.find(b => b.name === anchor), from = (keepSet.has(part) ? kept : incoming).bones.find(b => b.name === anchor)
    if (!to || !from) return
    const turned = turn(to.rotation, inverse(from.rotation)), start = from.position, end = to.position
    for (const bone of bones) {
      if (partOf(incoming.bones, bone.name) !== part || !own(bone.name)) continue
      bone.rotation = turn(turned, bone.rotation)
      if (bone.position && start && end) bone.position = rotate(turned, bone.position.map((v, k) => v - start[k])).map((v, k) => v + end[k])
    }
  }
  follow('face', 'head', 'Head')
  for (const side of ['L_', 'R_']) follow('hands', 'body', side + 'Forearm', name => name.startsWith(side))
  return {
    state: { body: 100, hands: 100, face: 100, mirror: false },
    pose: { bones: Object.fromEntries(bones.map(b => [b.name, b.rotation])) },
    axes: incoming.axes ?? kept.axes ?? 'Y up, Z forward',
    bones,
  }
}
