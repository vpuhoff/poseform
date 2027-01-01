// Automatic snapshots, named versions and comparing them.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { SEX } from '../controls.ts'
import { describeDiff, diffPoses, type Shown } from '../pose-diff.ts'
import { KEPT, versionName, type Content, type Listed, type Saved } from '../versions.ts'
import { baseOf, checkRegion, checkTarget, content, toView, viewSchema, when, write, type Studio } from './shared.ts'

const refSchema = z.string().describe('Имя версии, номер автоснимка из list_versions или last — последний автоснимок')

const baseLine = (pose: any) => baseOf({ base: !pose ? 'none' : pose.source ? 'known' : pose.sample ? 'sample' : pose.bones ? 'bones' : 'window', source: pose?.source })
const modelLine = ({ state, model }: Content) => SEX[Number(state.sex)] + (Number(state.sex) === 2 && model ? ` (${model})` : '')

/** What this snapshot changed against the one before it. */
function step(now: Saved, before?: Saved) {
  if (!before) return baseLine(now.pose)
  const ids = Object.keys(now.state).filter(id => now.state[id] !== before.state[id])
  const parts = ids.slice(0, 3).map(id => `${id} ${id === 'sex' ? `${SEX[Number(before.state[id])]} → ${SEX[Number(now.state[id])]}` : `${before.state[id]} → ${now.state[id]}`}`)
  if (ids.length > 3) parts.push(`и ещё ${ids.length - 3}`)
  if (JSON.stringify(now.pose) !== JSON.stringify(before.pose)) parts.unshift(baseLine(now.pose).replace(/\.$/, ''))
  return parts.join(', ') || 'сменились модель или исходные файлы'
}

export function registerVersions(server: McpServer, studio: Studio) {
  const { app, sources, store, text } = studio
  server.registerTool('save_version', {
    title: 'Сохранить версию позы',
    description: 'Сохраняет текущую позу целиком под именем. Версии лежат на диске и переживают перезапуск службы. Вернуть: load_version, сравнить: compare_versions. Сохраняйте версию перед крупными правками и когда поза понравилась пользователю.',
    inputSchema: {
      name: z.string().describe('До 60 знаков: буквы, цифры, пробел, точка, _ и -'),
      note: z.string().max(500).optional().describe('Заметка: что в этой версии'),
      overwrite: z.boolean().default(false).describe('Заменить версию с таким именем'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ name, note, overwrite }) => app.run(async page => {
    versionName(name)
    const { bones, axes } = JSON.parse(await page.evaluate(() => window.__poseform.exportJson()))
    const { id, file } = await store.saveVersion(name, { at: new Date().toISOString(), note, ...await content(page), sources: structuredClone(sources), axes, bones }, overwrite)
    return text(`Версия "${id}" сохранена: ${file}`)
  }))

  server.registerTool('list_versions', {
    title: 'Версии и автоснимки',
    description: `Именованные версии поз и автоснимки, новые первыми. Автоснимок пишется сам после каждого изменения позы, и через инструменты, и в окне; хранится ${KEPT} последних. У автоснимка указано, чем он отличается от предыдущего. Студию не открывает.`,
    inputSchema: { snapshots: z.number().int().min(0).max(KEPT).default(10).describe('Сколько последних автоснимков показать') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ snapshots }) => {
    const versions = await store.versions(), { total, list } = await store.snapshots(Math.min(KEPT, snapshots + 1))
    const row = ({ id, saved }: Listed, what: (s: Saved) => string) => saved ? `${id} — ${when(saved.at)}, модель ${modelLine(saved)}. ${what(saved)}` : `${id} — файл повреждён`
    return text([
      versions.length ? `Версии (${versions.length}):` : 'Именованных версий нет. Сохранить текущую позу: save_version.',
      ...versions.map(v => row(v, s => baseLine(s.pose) + (s.note ? ` Заметка: ${s.note}` : ''))),
      ...(snapshots ? ['', total ? `Автоснимки (${Math.min(snapshots, total)} из ${total}):` : 'Автоснимков ещё нет.',
        ...list.slice(0, snapshots).map((s, i) => row(s, saved => step(saved, list[i + 1]?.saved)))] : []),
    ].join('\n'))
  })

  server.registerTool('load_version', {
    title: 'Вернуть версию позы',
    description: 'Ставит на модель позу из именованной версии или автоснимка вместе с регуляторами. Отменяется через history. Своя модель на экране остаётся; если версия сделана на своей модели, а сейчас никакая своя не загружена, загружает её по сохранённому пути.',
    inputSchema: { version: refSchema },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ version }) => app.run(async page => {
    const { id, saved } = await store.get(version)
    const notes = await studio.putSaved(page, saved)
    return text([`Загружено: ${id}, ${when(saved.at)}. ${baseLine(saved.pose)}`, ...notes].join('\n'))
  }))

  server.registerTool('compare_versions', {
    title: 'Сравнить две версии',
    description: 'Показывает две позы на одной модели: верхний ряд A, нижний B, и словами — какие суставы повернулись, куда сдвинулись кисти, стопы и голова, что изменилось на лице и какие регуляторы отличаются. Обе позы ставятся на модель с экрана, поэтому разница пропорций не мешает. Текущая поза и история не меняются.',
    inputSchema: {
      a: z.string().describe('Имя версии, номер автоснимка, last — последний автоснимок, current — поза в студии'),
      b: z.string().default('current').describe('То же, что a. По умолчанию текущая поза'),
      views: z.array(viewSchema).min(1).max(4).default(['front', 'three_quarter_left', 'model_left']),
      focus: z.object({ region: z.string().describe('id части тела из list_controls'), side: z.enum(['L', 'R', 'both']).default('L') }).optional().describe('Крупный план'),
      save_path: z.string().optional().describe('Также сохранить картинку в .jpg'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ a, b, views, focus, save_path, overwrite }) => app.run(async page => {
    if (focus) await checkRegion(page, focus.region)
    const file = save_path && await checkTarget(save_path, '.jpg', overwrite)
    const pick = async (ref: string) => ref.trim() === 'current' ? { id: 'текущая поза', saved: await content(page) as Content } : store.get(ref)
    const sides = [await pick(a), await pick(b)]
    const r: { shown: Shown[]; shot: { data: string; width: number; height: number } } = await page.evaluate(([list, shot]) => window.__poseform.compareVersions(list, shot), [
      sides.map(({ saved }, i) => ({ title: 'AB'[i], state: saved.state, pose: saved.pose })),
      { views: views.map(toView), focus, zoom: 1, grid: true, labels: true, background: '#24262b', mime: 'image/jpeg', width: 400, height: 600 },
    ] as const)
    if (file) await write(file, Buffer.from(r.shot.data, 'base64'))
    const models = sides.map(s => modelLine(s.saved))
    const result = text([
      `A: ${sides[0].id}. ${baseLine(sides[0].saved.pose)}`, `B: ${sides[1].id}. ${baseLine(sides[1].saved.pose)}`,
      ...(models[0] !== models[1] ? [`Сохранены на разных моделях (A — ${models[0]}, B — ${models[1]}), сравнение на модели с экрана.`] : []),
      describeDiff(diffPoses(r.shown[0], r.shown[1])),
      `${r.shot.width}×${r.shot.height}, верхний ряд A, нижний B: ${views.map(v => toView(v).label).join(', ')}${file ? `\nСохранено: ${file}` : ''}`,
    ].join('\n'))
    result.content.push({ type: 'image', data: r.shot.data, mimeType: 'image/jpeg' })
    return result
  }))

  server.registerTool('delete_version', {
    title: 'Удалить версию',
    description: 'Удаляет именованную версию с диска без возможности вернуть. Текущая поза не меняется. Автоснимки удаляются сами, старые первыми.',
    inputSchema: { name: z.string() },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, async ({ name }) => text(`Версия "${await store.removeVersion(name)}" удалена.`))
}
