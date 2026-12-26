// Runs the Python scripts of sims4_export, which are kept as their author checked them in the game.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile), here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
const TOOL = here('../sims4_export/tools/poseform_to_sims4.py'), CHECK = here('./sims4-check.py')
const TEMPLATE = here('../sims4_export/data/templates/a_CAS_trait_romantic_m_cockHeadAndSway_x.clip')

async function python(args: string[]) {
  const names = process.env.PYTHON ? [process.env.PYTHON] : process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  for (const name of names) {
    try {
      return (await run(name, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONWARNINGS: 'ignore' } })).stdout
    } catch (e) {
      const { code, stderr } = e as { code?: string | number; stderr?: string }
      if (code === 'ENOENT') continue
      // The scripts end a refusal with "ошибка: …"; anything else is a traceback, whose last line says the most.
      throw new Error(`Сборка для Sims 4 не удалась: ${stderr?.trim().split('\n').at(-1)?.replace(/^(ошибка|\w+Error): /, '').replace('--template', 'template') ?? e}`)
    }
  }
  throw new Error('Для экспорта в Sims 4 нужен Python 3.8 или новее: установите его или укажите путь в переменной PYTHON')
}

export interface Built { clip: string; channels: number; seconds: number; joints: number; worst: string; worst_cm: number }

/** Returns the finished files by extension; nothing is written outside a temporary folder. */
export async function buildSims4(pose: string, o: { kind: 'package' | 'clip'; name?: string; template?: string; sex: string; mirror: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), 'poseform-sims4-'))
  try {
    const source = join(dir, 'pose.json'), flags = o.mirror ? [] : ['--no-mirror']
    await writeFile(source, pose)
    let made: Record<string, string>
    if (o.kind === 'package') {
      made = { '.package': join(dir, 'pose.package') }
      await python([TOOL, 'trait', source, '--out', made['.package'], '--sex', o.sex, ...(o.template ? ['--template', o.template] : []), ...flags])
    } else {
      await python([TOOL, 'clip', source, '--template', o.template ?? TEMPLATE, '--out', dir, '--name', o.name!, ...flags])
      made = { '.clip': join(dir, o.name + '.clip'), '.clipheader': join(dir, o.name + '.clipheader') }
    }
    const report: Built = JSON.parse(await python([CHECK, Object.values(made)[0], source, o.mirror ? '1' : '0']))
    const files = Object.fromEntries(await Promise.all(Object.entries(made).map(async ([ext, file]) => [ext, await readFile(file)] as const)))
    return { files, report, template: basename(o.template ?? TEMPLATE) }
  } finally { await rm(dir, { recursive: true, force: true }) }
}
