// Reads a posed Sims 4 rig out of a .blend. Needs Blender; the file format is not parsed here.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SCRIPT = fileURLToPath(new URL('./blender_pose.py', import.meta.url))
const FLIP = fileURLToPath(new URL('./flip_pose.py', import.meta.url))
const TOOL = fileURLToPath(new URL('../sims4_export/tools/poseform_to_sims4.py', import.meta.url))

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

export interface BlendWriteReport {
  armature: string
  action: string
  bones: number
  worst_cm: number
}

async function blenderExists(name: string) {
  try {
    await run(name, ['--version'], { timeout: 20_000 })
    return true
  } catch (e) {
    return (e as { code?: string }).code !== 'ENOENT'
  }
}

async function blenderPath() {
  const name = process.env.BLENDER || 'blender'
  if (await blenderExists(name)) return name
  throw new Error('Для работы с .blend нужен Blender 2.93 или новее: установите его или укажите путь в переменной BLENDER')
}

async function hasCollada(name: string) {
  try {
    await run(name, ['-b', '--factory-startup', '--python-expr',
      "import bpy,sys; sys.exit(0 if 'collada_import' in dir(bpy.ops.wm) else 1)"], { timeout: 30_000 })
    return true
  } catch {
    return false
  }
}

/** Blender that can import a Sims 4 .dae. Blender 5 dropped COLLADA; 4.5 LTS still has it. */
export async function blenderDaePath() {
  const tried: string[] = []
  for (const name of [process.env.BLENDER_DAE, 'blender_45', process.env.BLENDER, 'blender']) {
    if (!name || tried.includes(name)) continue
    tried.push(name)
    if (await blenderExists(name) && await hasCollada(name)) return name
  }
  throw new Error('Для сборки .blend из .dae нужен Blender 4.x с импортом COLLADA: установите blender_45 или укажите путь в переменной BLENDER_DAE')
}

function blenderError(e: unknown, timeout: string, fallback: string, tag: string): never {
  const err = e as { killed?: boolean; stderr?: string; stdout?: string; message?: string }
  const text = `${err.stderr ?? ''}\n${err.stdout ?? ''}`
  const line = text.split('\n').map(s => s.trim()).filter(Boolean).reverse().find(s => s.includes(`[${tag}] ошибка:`) || /Error|error:/.test(s))
  if (err.killed) throw new Error(timeout)
  throw new Error(line?.replace(new RegExp(`^.*\\[${tag}\\] ошибка:\\s*`), '') || err.message || fallback)
}

async function python(args: string[]) {
  const names = process.env.PYTHON ? [process.env.PYTHON] : process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  for (const name of names) {
    try {
      return (await run(name, args, { timeout: 150_000, maxBuffer: 8_000_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' } })).stdout
    } catch (e) {
      const { code, stderr, stdout, killed } = e as { code?: string | number; stderr?: string; stdout?: string; killed?: boolean }
      if (code === 'ENOENT') continue
      if (killed) throw new Error('Сборка .blend не успела за 150 с')
      const lines = `${stdout ?? ''}\n${stderr ?? ''}`.trim().split('\n').map(s => s.trim()).filter(Boolean)
      const text = [...lines].reverse().find(s => /ошибка:|Error|error:/.test(s)) ?? lines.at(-1)
      throw new Error(`Сборка .blend не удалась: ${text?.replace(/^(ошибка|\w+Error):\s*/, '') ?? e}`)
    }
  }
  throw new Error('Для сборки .blend нужен Python 3.8 или новее: установите его или укажите путь в переменной PYTHON')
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

/** Poseform JSON → .blend on a Sims 4 rig. DAE needs a Blender with COLLADA import. */
export async function writeBlend(pose: string, o: { rig: string; out: string; name: string }): Promise<BlendWriteReport> {
  const blender = extname(o.rig).toLowerCase() === '.dae' ? await blenderDaePath() : await blenderPath()
  const dir = await mkdtemp(join(tmpdir(), 'poseform-blend-out-'))
  const source = join(dir, 'pose.json'), report = join(dir, 'report.json')
  try {
    await writeFile(source, pose)
    await python([TOOL, 'blend', '--rig', o.rig, '--out', o.out, '--name', o.name, '--blender', blender, '--report', report, source])
    const data = JSON.parse(await readFile(report, 'utf8')) as { armature: string; poses: { action?: string; bones_posed: number; joint_error_cm_max: number }[] }
    const poseRep = data.poses[0]
    return { armature: data.armature, action: poseRep.action ?? o.name, bones: poseRep.bones_posed, worst_cm: poseRep.joint_error_cm_max }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
