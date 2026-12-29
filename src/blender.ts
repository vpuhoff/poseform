// Reads a posed Sims 4 rig out of a .blend. Needs Blender; the file format is not parsed here.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SCRIPT = fileURLToPath(new URL('./blender_pose.py', import.meta.url))
const FLIP = fileURLToPath(new URL('./flip_pose.py', import.meta.url))

export interface BlendReport {
  armature: string
  action: string | null
  frame: number
  bones: number
  axes_fit_error_cm: number
  scale: number
  actions: string[]
  pose_flipped?: boolean
}

export interface FlipReport {
  armature: string
  pose_flipped: boolean
  saved: string
  L_Hand?: number[]
  R_Hand?: number[]
}

async function blenderPath() {
  const name = process.env.BLENDER || 'blender'
  try {
    await run(name, ['--version'], { timeout: 20_000 })
    return name
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') return name
    throw new Error('Для работы с .blend нужен Blender 2.93 или новее: установите его или укажите путь в переменной BLENDER')
  }
}

function blenderError(e: unknown, timeout: string, fallback: string, tag: string): never {
  const err = e as { killed?: boolean; stderr?: string; stdout?: string; message?: string }
  const text = `${err.stderr ?? ''}\n${err.stdout ?? ''}`
  const line = text.split('\n').map(s => s.trim()).filter(Boolean).reverse().find(s => s.includes(`[${tag}] ошибка:`) || /Error|error:/.test(s))
  if (err.killed) throw new Error(timeout)
  throw new Error(line?.replace(new RegExp(`^.*\\[${tag}\\] ошибка:\\s*`), '') || err.message || fallback)
}

/** Poseform JSON extracted from the current pose, an Action or a frame of the .blend. */
export async function readBlend(path: string, o: { action?: string; frame?: number; armature?: string } = {}) {
  const blender = await blenderPath()
  const dir = await mkdtemp(join(tmpdir(), 'poseform-blend-'))
  const out = join(dir, 'pose.json')
  try {
    const args = ['-b', '--factory-startup', '--disable-autoexec', path, '--python', SCRIPT, '--', '--out', out]
    if (o.action) args.push('--action', o.action)
    if (o.frame !== undefined) args.push('--frame', String(o.frame))
    if (o.armature) args.push('--armature', o.armature)
    let stdout = '', stderr = ''
    try {
      ({ stdout, stderr } = await run(blender, args, {
        timeout: 120_000, maxBuffer: 8_000_000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' },
      }))
    } catch (e) {
      blenderError(e, 'Blender не успел прочитать файл за 120 с', 'Blender не смог прочитать файл', 'poseform_blend')
    }
    const pose = JSON.parse(await readFile(out, 'utf8'))
    const line = `${stdout}\n${stderr}`.split('\n').reverse().find(s => s.includes('[poseform_blend] {'))
    const report = line ? JSON.parse(line.slice(line.indexOf('{'))) as BlendReport : undefined
    return { pose, report }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Mirrors the current armature pose left-right and writes the .blend. Running twice restores it. */
export async function flipBlend(path: string, o: { out?: string; armature?: string } = {}) {
  const blender = await blenderPath()
  const out = o.out ?? path
  const args = ['-b', '--factory-startup', '--disable-autoexec', path, '--python', FLIP, '--', path]
  if (o.out) args.push(out)
  if (o.armature) args.push('--armature', o.armature)
  let stdout = '', stderr = ''
  try {
    ({ stdout, stderr } = await run(blender, args, {
      timeout: 120_000, maxBuffer: 8_000_000,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' },
    }))
  } catch (e) {
    blenderError(e, 'Blender не успел отразить позу за 120 с', 'Blender не смог отразить позу', 'poseform_flip')
  }
  const line = `${stdout}\n${stderr}`.split('\n').reverse().find(s => s.includes('[poseform_flip] {'))
  const report = line ? JSON.parse(line.slice(line.indexOf('{'))) as FlipReport : undefined
  return { out, report }
}
