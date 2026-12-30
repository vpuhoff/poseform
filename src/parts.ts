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
    i = bones[i].parent
  }
  return 'body'
}

export function keepExcept(parts: Part[]): Part[] {
  return PARTS.filter(p => !parts.includes(p))
}

/** Incoming pose, with the listed parts taken from the pose that was already on screen. */
export function mergeParts(incoming: PoseFile, kept: PoseFile, keep: Part[]): PoseFile {
  if (!incoming.bones.length) throw new Error('В новой позе нет костей для частичной загрузки')
  if (!kept.bones.length) throw new Error('Текущая поза ещё не записана костями: сначала загрузите или сохраните её')
  const keepSet = new Set(keep)
  const keptBy = new Map(kept.bones.map(b => [b.name, b]))
  const faceFrom = keepSet.has('face') ? kept : incoming
  const bones = incoming.bones.map(bone => {
    const src = keepSet.has(partOf(incoming.bones, bone.name)) ? keptBy.get(bone.name) ?? bone : bone
    return { ...bone, rotation: src.rotation, position: src.position ?? bone.position, rest: src.rest ?? bone.rest, offset: src.offset ?? bone.offset }
  })
  // Face shifts are measured from Head: its place comes from the same source as the face.
  const head = bones.find(b => b.name === 'Head'), faceHead = faceFrom.bones.find(b => b.name === 'Head')
  if (head && faceHead?.position) head.position = faceHead.position
  return {
    state: { body: 100, hands: 100, face: 100, mirror: false },
    pose: { bones: Object.fromEntries(bones.map(b => [b.name, b.rotation])) },
    axes: incoming.axes ?? kept.axes ?? 'Y up, Z forward',
    bones,
  }
}
