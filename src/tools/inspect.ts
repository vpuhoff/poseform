// Documentation and tools that only look at the pose.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { changed, SEX } from '../controls.ts'
import { describeClashes, describeContact, describeEffects, describePose, describePoseCheck, describeQuality, ENDS, type Clash, type Effect, type GroundContact, type PoseCheck, type PoseParts, type Skeleton } from '../report.ts'
import { when, getControls, json, write, type Status, type Studio, baseOf, MALE_DAE } from './shared.ts'
import type { Sources } from '../versions.ts'

const DOCS = {
  guide: { file: 'GUIDE.md', uri: 'poseform://docs/guide', title: 'Гайд Poseform MCP', description: 'Как правильно работать с MCP: цикл позы, фото, Blender и мод' },
  agents: { file: 'AGENTS.md', uri: 'poseform://docs/agents', title: 'Правила агента', description: 'Краткие инструкции агенту: подключение, Chromium, порядок инструментов' },
  readme: { file: 'README.md', uri: 'poseform://docs/readme', title: 'Справка Poseform MCP', description: 'Установка, подключение клиентов, все инструменты и ограничения' },
  sims4: { file: 'SIMS4.md', uri: 'poseform://docs/sims4', title: 'Мод позы Sims 4', description: 'CAS, Pose Player, проверка пакета и ориентация клипа' },
} as const

type DocTopic = keyof typeof DOCS
const DOC_TOPICS = Object.keys(DOCS) as [DocTopic, ...DocTopic[]]
const docPath = (topic: DocTopic) => fileURLToPath(new URL(`../../${DOCS[topic].file}`, import.meta.url))
const readDoc = (topic: DocTopic) => readFile(docPath(topic), 'utf8')

const modelLine = (sex: string, model?: string | null) => `Модель: ${sex}${model ? ` (${model})` : ' (встроенная)'}.`

function pathLines(sources: Sources, sex?: string) {
  const dae = sex === 'male' ? MALE_DAE : sources.customDae
  return [
    dae && `Модель DAE: ${dae}`,
    !sex && `Модель DAE (мужская): ${MALE_DAE}`,
    sources.photoFiles.length && `Фото: ${sources.photoFiles.join(', ')}`,
    sources.lastBlend && `Blend: ${sources.lastBlend}`,
  ].filter(Boolean) as string[]
}

export function registerInspect(server: McpServer, studio: Studio) {
  const { app, text } = studio
  for (const topic of DOC_TOPICS) {
    const doc = DOCS[topic]
    server.registerResource(topic, doc.uri, { title: doc.title, description: doc.description, mimeType: 'text/markdown' }, async uri => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: await readDoc(topic) }],
    }))
  }

  server.registerTool('docs', {
    title: 'Документация Poseform',
    description: 'Читает, как правильно пользоваться MCP. Без аргументов отдаёт GUIDE.md. topic: guide — полный гайд, agents — правила агента, readme — установка и все инструменты, sims4 — CAS, Pose Player и проверка пакета. Студию не открывает. Вызывайте в начале работы и когда нужен порядок цикла или ограничения инструмента.',
    inputSchema: { topic: z.enum(DOC_TOPICS).default('guide').describe('guide — как работать, agents — правила агента, readme — полная справка, sims4 — мод позы Sims 4') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ topic }) => text(await readDoc(topic)))

  server.registerTool('status', {
    title: 'Состояние сессии',
    description: 'Какая модель на экране, откуда взята базовая поза (пример, фото, файл), сколько ручных правок и шагов в истории. Печатает пути DAE, фото и последнего .blend, если они известны. Не открывает студию, если она закрыта. Вызывайте в начале новой задачи.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const name = studio.name ? [`Студия: ${studio.name}.`] : []
    // Closed for idling is as good as open: it comes back with everything it had.
    if (!app.opened && !app.resting) {
      // The paths are still in the snapshot: the studio itself learns them only when it opens.
      const last = await studio.lastPose(), saved = last?.saved, sex = saved && SEX[saved.state.sex as number]
      const extra = [...sex ? [modelLine(sex, saved.model)] : [], ...pathLines(saved?.sources ?? studio.sources, sex)]
      return text([...name, `Студия ещё не открыта. Она откроется при первом вызове другого инструмента, ${last ? `с последней позой: автоснимок ${last.id} (${when(last.saved.at)})` : 'с позой из примера'}.`, ...extra].join('\n'))
    }
    return app.run(async page => {
      const s: Status = await page.evaluate(() => window.__poseform.status())
      return text([...name, modelLine(SEX[s.sex], s.model), baseOf(s), `Ручных правок: ${s.edits}.`, `История: отменить можно ${s.undo}, повторить ${s.redo}.`, ...pathLines(studio.sources, SEX[s.sex])].join('\n'))
    })
  })

  server.registerTool('get_pose', {
    title: 'Итоговая поза',
    description: 'Где на самом деле находятся суставы и куда направлены кости: базовая поза вместе с правками. Углы и координаты те же, что в render: азимут 0 — к камере front, 90 — к её правому краю. effects показывает, куда сейчас сдвинет кисть, стопу или голову +10 на каждом регуляторе части тела: вызывайте перед подбором, знаки зависят от позы.',
    inputSchema: {
      fingers: z.boolean().default(false).describe('Добавить суставы пальцев'),
      effects: z.object({ region: z.enum(Object.keys(ENDS) as [string, ...string[]]), side: z.enum(['L', 'R']).default('L').describe('Для парных частей') }).optional()
        .describe('Например {"region": "arm", "side": "L"}; тогда вместо всей позы вернётся только этот расчёт'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ fingers, effects }) => app.run(async page => {
    if (!effects) return text(describePose(await page.evaluate(() => window.__poseform.skeleton()) as Skeleton, fingers))
    const { region } = effects, paired = (await page.evaluate(() => window.__poseform.regions()) as { id: string; paired: boolean }[]).find(r => r.id === region)!.paired
    const side = paired ? effects.side : '', [end, twistEnd] = ENDS[region].map(n => (side && side + '_') + n)
    return text(describeEffects(await page.evaluate(a => window.__poseform.effects(...a), [region, side, end, twistEnd ?? end] as const) as Effect[]))
  }))

  server.registerTool('get_state', {
    title: 'Текущее состояние',
    description: 'Только ручные правки: регуляторы, отличающиеся от значений по умолчанию. Итоговые углы — в get_pose. path сохраняет позу целиком в .json для load_state.',
    inputSchema: { path: z.string().optional(), overwrite: z.boolean().default(false) },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ path, overwrite }) => app.run(async page => {
    const file = path && await studio.target(path, '.json', overwrite)
    if (file) await write(file, await page.evaluate(() => window.__poseform.exportJson()))
    return text(`Изменено: ${json(changed(await getControls(page)))}${file ? `\nСохранено: ${file}` : ''}`)
  }))

  server.registerTool('evaluate_pose', {
    title: 'Сводная проверка позы',
    description: 'За один вызов выполняет check_pose, check_intersections и check_contact. Первая строка — valid: false, если есть хотя бы одна ошибка: сломанный сустав, искажение лица или заметное пересечение. Дальше ошибки и предупреждения в том порядке, в котором их исправлять, с регуляторами. Стопа в воздухе сама по себе не ошибка, предупреждение будет, только если она висит не выше 2 см над полом. Общего балла нет. Равновесие и сходство с фото не проверяет. Рендер не нужен, поза не меняется. Вызывайте после крупных правок и перед экспортом.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => app.run(async page => text(describeQuality(await page.evaluate(() => {
    const studio = window.__poseform
    return { pose: studio.checkPose(false, 'all'), clashes: studio.intersections(), contact: studio.footContact() }
  }) as PoseParts))))

  server.registerTool('check_contact', {
    title: 'Касание стоп пола',
    description: 'Считает по сетке, касается ли каждая стопа пола: зазор подошвы, пятки и носка, высота лодыжки и тип опоры. У сидячей позы — ещё и зазор под тазом. Рендер не нужен. Если лодыжка заметно выше, чем у стоящей стопы, пишет, что одними регуляторами стопы подошву не опустить. Позу не меняет.',
    inputSchema: { side: z.enum(['L', 'R', 'both']).default('both').describe('Стопа модели') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ side }) => app.run(async page => text(describeContact(await page.evaluate(() => window.__poseform.footContact()) as GroundContact, side))))

  server.registerTool('check_intersections', {
    title: 'Пересечения частей тела',
    description: 'Проверяет, не ушли ли кисти и предплечья в тело, одежду или другую руку, а голень и бедро — в другую ногу. Бёдра мягкие: их перекрытие до 2 см или до 3% не показывается. Показывает долю части внутри, глубину и куда сдвигать. Одежда с открытыми краями (пиджак, юбка) может давать неточный ответ: проверяйте рендером.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => app.run(async page => text(describeClashes(await page.evaluate(() => window.__poseform.intersections()) as Clash[]))))

  server.registerTool('check_pose', {
    title: 'Сломанные суставы и искажения лица',
    description: 'Сравнивает сгиб, отклонение вбок и скрутку каждого сустава с пределами человеческого тела: колено или локоть согнуты вбок или назад, кисть или фаланга провёрнута вокруг кости, рука уведена слишком далеко назад. На лице ищет вывернутую челюсть, разъехавшиеся глаза, перекрученные веки, излом бровей и слишком сильные сдвиги губ, щёк и носа. Называет кость, угол или сдвиг, норму и регулятор, который вернёт в норму. Проверяет корпус, руки, ноги, пальцы и лицо. Рендер не нужен, поза не меняется. Вызывайте после переноса с фото, загрузки позы и крупных правок.',
    inputSchema: { part: z.enum(['all', 'body', 'face']).default('all').describe('Что проверять: всё, только тело или только лицо вместе с шеей и головой') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ part }) => app.run(async page => text(describePoseCheck(await page.evaluate(p => window.__poseform.checkPose(false, p), part) as PoseCheck))))
}
