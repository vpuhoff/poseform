/** Left-right mirror of a Poseform pose: L/R bones swap, X is reflected. */
import type { Bone, PoseFile } from './parts.ts'

export const twinName = (name: string) => name.replace(/(^|_)([LR])_/, (_, a, s) => a + (s === 'L' ? 'R_' : 'L_'))

/** Studio mirror of a rest-frame quaternion: [x, y, z, w] → [x, −y, −z, w]. */
export const mirrorQuat = (q: number[]) => [q[0], -q[1], -q[2], q[3]]

const mirrorPoint = (p: number[]) => [-p[0], p[1], ...p.slice(2)]

function unit(q: number[]) {
  const n = Math.hypot(...q) || 1
  const u = q.map(v => v / n)
  return u[3] < 0 ? u.map(v => -v) : u
}

/** Mirrors a finished pose. Running twice restores the original bones. */
export function flipPoseFile(data: PoseFile): PoseFile {
  if (!data.bones.length) throw new Error('В позе нет костей для отражения')
  const byName = new Map(data.bones.map(b => [b.name, b]))
  const bones: Bone[] = data.bones.map(bone => {
    const src = byName.get(twinName(bone.name)) ?? bone
    return {
      ...bone,
      rotation: unit(mirrorQuat(src.rotation)),
      ...(src.position ? { position: mirrorPoint(src.position) } : {}),
      ...(src.rest ? { rest: mirrorPoint(src.rest) } : {}),
      ...(src.offset ? { offset: mirrorPoint(src.offset) } : {}),
    }
  })
  return {
    state: {
      body: 100, hands: 100, face: 100, mirror: false,
      ...(typeof data.state.sex === 'number' || typeof data.state.sex === 'boolean' ? { sex: data.state.sex } : {}),
      ...(typeof data.state.texture === 'boolean' ? { texture: data.state.texture } : {}),
      ...(typeof data.state.bones === 'boolean' ? { bones: data.state.bones } : {}),
    },
    pose: { bones: Object.fromEntries(bones.map(b => [b.name, b.rotation])) },
    axes: data.axes ?? 'Y up, Z forward',
    bones,
  }
}
