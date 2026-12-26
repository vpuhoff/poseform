// Reads a posed Sims 4 clip out of a .package. Uses the author's dbpf/s4clip readers; those files stay unchanged.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SCRIPT = fileURLToPath(new URL('./package_pose.py', import.meta.url))

export interface PackageReport {
  clip: string
  channels: number
  bones: number
  mirror: boolean
  clips: string[]
}

async function python(args: string[]) {
  const names = process.env.PYTHON ? [process.env.PYTHON] : process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  for (const name of names) {
    try {
      return await run(name, args, {
        timeout: 30_000, maxBuffer: 8_000_000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' },
      })
    } catch (e) {
      const err = e as { code?: string | number; stderr?: string; stdout?: string; message?: string; killed?: boolean }
      if (err.code === 'ENOENT') continue
      const text = `${err.stderr ?? ''}\n${err.stdout ?? ''}`
      const line = text.split('\n').map(s => s.trim()).filter(Boolean).reverse().find(s => s.includes('[poseform_package] ошибка:') || /Error|error:/.test(s))
      if (err.killed) throw new Error('Чтение .package не успело за 30 с')
      throw new Error(line?.replace(/^.*\[poseform_package\] ошибка:\s*/, '') || err.message || 'Не удалось прочитать .package')
    }
  }
  throw new Error('Для загрузки позы из .package нужен Python 3.8 или новее: установите его или укажите путь в переменной PYTHON')
}

/** Poseform JSON extracted from the CLIP resource of a Sims 4 .package. */
export async function readPackage(path: string, o: { clip?: string; mirror?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'poseform-package-'))
  const out = join(dir, 'pose.json')
  try {
    const args = [SCRIPT, path, '--out', out]
    if (o.clip) args.push('--clip', o.clip)
    if (o.mirror === false) args.push('--no-mirror')
    const { stdout, stderr } = await python(args)
    const pose = JSON.parse(await readFile(out, 'utf8'))
    const line = `${stdout}\n${stderr}`.split('\n').reverse().find(s => s.includes('[poseform_package] {'))
    const report = line ? JSON.parse(line.slice(line.indexOf('{'))) as PackageReport : undefined
    return { pose, report }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
