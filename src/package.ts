// Reads a posed Sims 4 clip out of a .package. Uses the author's dbpf/s4clip readers; those files stay unchanged.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SCRIPT = fileURLToPath(new URL('./package_pose.py', import.meta.url))
const INSPECT = fileURLToPath(new URL('./package_inspect.py', import.meta.url))

export interface PackageReport {
  clip: string
  channels: number
  bones: number
  mirror: boolean
  clips: string[]
  tick: number | null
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
export async function readPackage(path: string, o: { clip?: string; mirror?: boolean; tick?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'poseform-package-'))
  const out = join(dir, 'pose.json')
  try {
    const args = [SCRIPT, path, '--out', out]
    if (o.clip) args.push('--clip', o.clip)
    if (o.tick !== undefined) args.push('--tick', String(o.tick))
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

export interface InspectClip {
  name: string
  version: number
  duration: number
  frames: number[] | null
  channels?: number
  error: string | null
  group: number
  instance: string
  hash_ok: boolean
  fnv64: string
  header: boolean
}

export interface InspectReport {
  kind: 'cas' | 'pose_player' | 'mixed' | 'unknown'
  resources: { type: string; group: string; instance: string; size: number }[]
  clips: InspectClip[]
  snippet: { instance: string; group: string; pack: string; fnv64_hi: string | null; class: string; pose_name: string | null } | null
  stbl: number
  icon_png: number
  icon_dds: number
}

export interface CheckReport {
  ok: boolean
  kind: string
  errors: string[]
  inspect: InspectReport
}

async function inspectPython(args: string[]) {
  const names = process.env.PYTHON ? [process.env.PYTHON] : process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  for (const name of names) {
    try {
      return (await run(name, args, {
        timeout: 30_000, maxBuffer: 8_000_000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' },
      })).stdout
    } catch (e) {
      const err = e as { code?: string | number; stderr?: string; stdout?: string; message?: string; killed?: boolean }
      if (err.code === 'ENOENT') continue
      if (err.killed) throw new Error('Разбор .package не успел за 30 с')
      if (err.stdout?.trim().startsWith('{')) return err.stdout
      throw new Error(err.stderr?.trim().split('\n').at(-1) || err.message || 'Не удалось разобрать .package')
    }
  }
  throw new Error('Для разбора .package нужен Python 3.8 или новее: установите его или укажите путь в переменной PYTHON')
}

export function describeInspect(report: InspectReport) {
  const lines = [`Тип: ${report.kind}. Ресурсов ${report.resources.length}.`]
  for (const r of report.resources) lines.push(`  ${r.type} ${r.group} ${r.instance} ${r.size} байт`)
  for (const c of report.clips) {
    const frames = c.frames ? c.frames.join(',') : (c.error ?? '?')
    lines.push(`Клип ${c.name}: instance ${c.instance}, FNV-64 ${c.fnv64} (${c.hash_ok ? 'совпадает' : 'не совпадает'}), версия ${c.version}, длительность ${c.duration.toFixed(4)} с, кадры ${frames}, заголовок ${c.header ? 'есть' : 'нет'}.`)
  }
  if (report.snippet) {
    lines.push(`Набор ${report.snippet.pack || '?'}: snippet ${report.snippet.instance}, ожидался ${report.snippet.fnv64_hi ?? '?'}, поза ${report.snippet.pose_name ?? '?'}.`)
  }
  lines.push(`STBL ${report.stbl}, иконка PNG ${report.icon_png}, DDS ${report.icon_dds}.`)
  if (report.kind === 'pose_player') lines.push('Для load_package этого файла передайте mirror: false.')
  if (report.clips.some(c => (c.frames ?? []).some(n => n > 1))) lines.push('В клипе несколько кадров: для load_package укажите tick. Тик 0 — A-поза.')
  return lines.join('\n')
}

export async function inspectPackage(path: string) {
  const report = JSON.parse(await inspectPython([INSPECT, 'inspect', path])) as InspectReport & { errors?: string[] }
  if (!report.kind) throw new Error(report.errors?.join('\n') || 'Не удалось разобрать .package')
  return report
}

export async function checkPackage(path: string, kind?: 'cas' | 'pose_player') {
  const args = [INSPECT, 'check', path]
  if (kind) args.push('--kind', kind)
  const report = JSON.parse(await inspectPython(args)) as CheckReport
  if (!report.inspect && report.errors) throw new Error(report.errors.join('\n'))
  return report
}
