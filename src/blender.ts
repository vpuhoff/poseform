// Reads a posed Sims 4 rig out of a .blend. Needs Blender; the file format is not parsed here.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SCRIPT = fileURLToPath(new URL('./blender_pose.py', import.meta.url))

export interface BlendReport {
  armature: string
  action: string | null
  frame: number
  bones: number
  axes_fit_error_cm: number
  scale: number
  actions: string[]
}

async function blenderPath() {
  const name = process.env.BLENDER || 'blender'
  try {
    await run(name, ['--version'], { timeout: 20_000 })
    return name
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') return name
    throw new Error('Для загрузки позы из Blender нужен Blender 2.93 или новее: установите его или укажите путь в переменной BLENDER')
  }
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
      const err = e as { killed?: boolean; stderr?: string; stdout?: string; message?: string }
      const text = `${err.stderr ?? ''}\n${err.stdout ?? ''}`
      const line = text.split('\n').map(s => s.trim()).filter(Boolean).reverse().find(s => s.includes('[poseform_blend] ошибка:') || /Error|error:/.test(s))
      if (err.killed) throw new Error('Blender не успел прочитать файл за 120 с')
      throw new Error(line?.replace(/^.*\[poseform_blend\] ошибка:\s*/, '') || err.message || 'Blender не смог прочитать файл')
    }
    const pose = JSON.parse(await readFile(out, 'utf8'))
    const line = `${stdout}\n${stderr}`.split('\n').reverse().find(s => s.includes('[poseform_blend] {'))
    const report = line ? JSON.parse(line.slice(line.indexOf('{'))) as BlendReport : undefined
    return { pose, report }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
