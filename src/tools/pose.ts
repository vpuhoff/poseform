// Tools that change the pose by hand.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { z } from 'zod'
import { describe, GROUPS, groupOf, resolve, show } from '../controls.ts'
import { flipBlend } from '../blender.ts'
import { flipPoseFile } from '../flip.ts'
import { fileSchema } from '../pose-file.ts'
import { describeClashes, describePressed, describeResolved, describeSeated, type Clash, type Pressed, type Resolved, type Seated, type Skeleton } from '../report.ts'
import { getControls, json, apply, checkRegion, baseOf, baked, type Studio } from './shared.ts'

/** Names of the places in contact.js. */
const PLACES = ['lower_back', 'upper_back', 'hip', 'hip_front', 'hip_back', 'belly', 'chest', 'opposite_chest', 'thigh', 'neck_back', 'head_back', 'cheek', 'chin', 'forehead'] as const

const DEG = 180 / Math.PI
const wrap = (d: number) => ((d + 180) % 360 + 360) % 360 - 180
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

function headAngles(s: Skeleton) {
  const h = s.Head, c = s.Spine2
  return {
    yaw: Math.atan2(h.front[0], h.front[2]) * DEG,
    pitch: Math.asin(Math.max(-1, Math.min(1, h.front[1]))) * DEG,
    roll: Math.atan2(h.side[1], h.up[1]) * DEG,
    chestYaw: Math.atan2(c.front[0], c.front[2]) * DEG,
  }
}

const showHead = (a: ReturnType<typeof headAngles>) =>
  `Голова: поворот ${Math.round(a.yaw)}°, наклон ${Math.round(a.pitch)}°, завал ${Math.round(a.roll)}°. Грудь смотрит на ${Math.round(a.chestYaw)}°. Поворот 0 — к камере front, плюс — к левому боку модели.`

export function registerPose(server: McpServer, studio: Studio) {
  const { app, text } = studio
  server.registerTool('list_controls', {
    title: 'Список регуляторов',
    description: 'Регуляторы с диапазонами и текущими значениями. Без аргументов — все; group или region сужает список.',
    inputSchema: { group: z.enum(GROUPS).optional(), region: z.string().optional().describe('например arm, elbow, palm, Index, head') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ group, region }) => app.run(async page => {
    if (region) await checkRegion(page, region)
    const list = (await getControls(page)).filter(c => (!group || groupOf(c.group) === group) && (!region || c.region === region))
    return text(list.length ? describe(list) : 'Под эти условия регуляторов нет.')
  }))

  server.registerTool('set_controls', {
    title: 'Изменить регуляторы',
    description: 'Меняет сколько угодно регуляторов одним шагом истории. Ключи — id из list_controls; "arm_both_lift" задаёт обе стороны. При любой ошибке не меняется ничего. Значения округляются до целых.',
    inputSchema: {
      values: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).describe('Например {"arm_L_lift": 60, "head__y": -20, "sex": "male"}'),
      relative: z.boolean().default(false).describe('Прибавить числа к текущим значениям'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ values, relative }) => app.run(async page => {
    const changes = resolve(await getControls(page), values, relative)
    if (!Object.keys(changes).length) throw new Error('Не передано ни одного регулятора')
    await apply(page, changes)
    const now = await getControls(page)
    return text('Применено: ' + json(Object.fromEntries(now.filter(c => c.id in changes).map(c => [c.id, show(c)]))))
  }))

  server.registerTool('reset_controls', {
    title: 'Сбросить регуляторы',
    description: 'Без аргументов сбрасывает все ручные правки частей тела. region сбрасывает одну часть. include_general возвращает также силу переноса, отражение и отображение (модель остаётся прежней). Отменяется через history.',
    inputSchema: { region: z.string().optional(), side: z.enum(['L', 'R', 'both']).default('both'), include_general: z.boolean().default(false) },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ region, side, include_general }) => app.run(async page => {
    if (region) await checkRegion(page, region)
    const targets = (await getControls(page)).filter(c => c.id !== 'sex' &&
      (c.region === 'general' ? include_general : (!region || c.region === region) && (side === 'both' || !c.side || c.side === side)))
    await apply(page, Object.fromEntries(targets.map(c => [c.id, c.default])))
    const done = targets.filter(c => c.value !== c.default).map(c => c.id).join(', ')
    return text(done ? `Сброшено: ${done}` : `Ручных правок не было. ${baseOf(await page.evaluate(() => window.__poseform.status()))}`)
  }))

  server.registerTool('history', {
    title: 'Отмена и повтор',
    description: 'Отменяет или повторяет шаги. История общая с окном приложения, хранит 50 шагов.',
    inputSchema: { action: z.enum(['undo', 'redo']), steps: z.number().int().min(1).max(50).default(1) },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ action, steps }) => app.run(async page => {
    const r = await page.evaluate(([d, n]) => window.__poseform.history(d, n), [action === 'undo' ? -1 : 1, steps] as const)
    return text(`Шагов выполнено: ${r.moved} из ${steps}. Можно отменить: ${r.canUndo ? 'да' : 'нет'}, повторить: ${r.canRedo ? 'да' : 'нет'}`)
  }))

  server.registerTool('flip_pose', {
    title: 'Отразить позу',
    description: 'Отражает позу слева направо: левая и правая стороны меняются местами. Повторный вызов возвращает исходную позу. Без path отражается текущая поза в студии, одним шагом истории; правки после этого уже в костях, регуляторы с нуля. С path отражается файл .blend: ключи анимации снимаются, в сцене ставится или снимается метка pose_flipped. Пока pose_flipped истинна, поза в Blender показана как в CAS. Нужен Blender 2.93+.',
    inputSchema: {
      path: z.string().optional().describe('Файл .blend. Без него отражается текущая поза студии'),
      out: z.string().optional().describe('Куда сохранить отражённый .blend; иначе перезаписывается path'),
      overwrite: z.boolean().default(false).describe('Разрешить перезапись существующего файла'),
      armature: z.string().optional().describe('Имя объекта арматуры, если их несколько'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, async ({ path, out, overwrite, armature }) => {
    if (!path) {
      if (out) throw new Error('out задаётся вместе с path к .blend')
      if (armature) throw new Error('armature задаётся вместе с path к .blend')
      return app.run(async page => {
        const current = await baked(page)
        if (!current.bones.length) throw new Error('В текущей позе нет костей для отражения')
        const flipped = fileSchema.parse(flipPoseFile(current))
        const controls = await getControls(page)
        const defaults: Record<string, number | boolean> = await page.evaluate(() => window.__poseform.defaults())
        const sex = controls.find(c => c.id === 'sex')!
        const next = { ...defaults, sex: sex.value, texture: controls.find(c => c.id === 'texture')!.value, bones: controls.find(c => c.id === 'bones')!.value, body: 100, hands: 100, face: 100, mirror: false }
        if (flipped.pose) flipped.pose.source = { file: 'flip_pose' }
        await page.evaluate(([s, p, b, sex]) => window.__poseform.load(s, p, b, sex), [next, flipped.pose, flipped.bones, sex.value] as const)
        return text(`Поза отражена слева направо. Повторный flip_pose вернёт исходную. Регуляторы начинаются с нуля: отражение уже в костях.`)
      })
    }
    const file = studio.path(path, !out)
    if (extname(file).toLowerCase() !== '.blend') throw new Error('Нужен файл .blend')
    if (!await stat(file).catch(() => null)) throw new Error(`Нет файла: ${file}`)
    let target = file
    if (out) target = await studio.target(out, '.blend', overwrite)
    else if (!overwrite) throw new Error(`Файл уже есть: ${file}. Для замены передайте overwrite: true или укажите out`)
    const { report } = await flipBlend(file, { out: out ? target : undefined, armature })
    const hands = report?.L_Hand && report.R_Hand ? ` Кисти: L ${report.L_Hand.join(', ')}, R ${report.R_Hand.join(', ')}.` : ''
    return text(`Отражено: ${report?.saved ?? target}. pose_flipped: ${report?.pose_flipped ? 'да, поза показана как в CAS' : 'нет, исходные стороны'}.${hands}`)
  })

  server.registerTool('set_head', {
    title: 'Поставить голову',
    description: 'Ставит голову в градусах итоговой позы, как в get_pose. yaw: 0 к камере front, плюс к левому боку модели. pitch: плюс вверх. roll: плюс завал. relative прибавляет к текущим углам. turn: other_side отражает поворот относительно груди. Недостающие оси не трогает.',
    inputSchema: {
      yaw: z.number().min(-180).max(180).optional().describe('Поворот, градусы'),
      pitch: z.number().min(-70).max(70).optional().describe('Наклон вверх/вниз, градусы'),
      roll: z.number().min(-70).max(70).optional().describe('Завал вбок, градусы'),
      relative: z.boolean().default(false).describe('Прибавить углы к текущим'),
      turn: z.enum(['other_side']).optional().describe('Повернуть голову в другую сторону относительно груди'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ yaw, pitch, roll, relative, turn }) => app.run(async page => {
    if (yaw === undefined && pitch === undefined && roll === undefined && !turn) throw new Error('Укажите yaw, pitch, roll или turn: other_side')
    if (turn && (yaw !== undefined || relative)) throw new Error('turn: other_side задаёт поворот сам, yaw и relative с ним не сочетаются')
    const read = async () => headAngles(await page.evaluate(() => window.__poseform.skeleton()) as Skeleton)
    const start = await read()
    const target = {
      yaw: turn ? start.chestYaw - wrap(start.yaw - start.chestYaw) : yaw === undefined ? undefined : relative ? start.yaw + yaw : yaw,
      pitch: pitch === undefined ? undefined : relative ? start.pitch + pitch : pitch,
      roll: roll === undefined ? undefined : relative ? start.roll + roll : roll,
    }
    if (target.yaw !== undefined) target.yaw = wrap(target.yaw)
    for (let i = 0; i < 8; i++) {
      const now = await read()
      const dy = target.yaw === undefined ? 0 : wrap(target.yaw - now.yaw)
      const dp = target.pitch === undefined ? 0 : target.pitch - now.pitch
      const dr = target.roll === undefined ? 0 : wrap(target.roll - now.roll)
      if (Math.abs(dy) < 1 && Math.abs(dp) < 1 && Math.abs(dr) < 1) break
      const controls = await getControls(page)
      const value = (id: string) => Number(controls.find(c => c.id === id)!.value)
      const next: Record<string, number> = {}
      if (target.yaw !== undefined) next.head__y = clamp(Math.round(value('head__y') + dy), -110, 110)
      if (target.pitch !== undefined) next.head__x = clamp(Math.round(value('head__x') - dp), -70, 70)
      if (target.roll !== undefined) next.head__z = clamp(Math.round(value('head__z') + dr), -70, 70)
      await apply(page, resolve(controls, next))
    }
    const done = await read()
    const miss = [
      target.yaw !== undefined && Math.abs(wrap(target.yaw - done.yaw)) >= 2 ? `поворот ${Math.round(done.yaw)}° вместо ${Math.round(target.yaw)}°` : '',
      target.pitch !== undefined && Math.abs(target.pitch - done.pitch) >= 2 ? `наклон ${Math.round(done.pitch)}° вместо ${Math.round(target.pitch)}°` : '',
      target.roll !== undefined && Math.abs(wrap(target.roll - done.roll)) >= 2 ? `завал ${Math.round(done.roll)}° вместо ${Math.round(target.roll)}°` : '',
    ].filter(Boolean)
    return text(`${showHead(done)}${miss.length ? `\nБлиже к цели регуляторы не пустили: ${miss.join(', ')}.` : ''}`)
  }))

  server.registerTool('place_hand', {
    title: 'Поставить кисть',
    description: 'Подбирает плечо, локоть и запястье, чтобы ладонь легла на место на теле, не заходя внутрь и не выходя за пределы суставов из check_pose. Меняет обычные регуляторы этой руки одним шагом истории, для head_back и neck_back ещё и ключицу; пальцы не трогает. Если в ответе есть пересечения, вызовите resolve_intersections. Если поза перенесена с фото, рука сохраняет вид с ракурса фото, а до места дотягивается в основном по глубине: так исправляют кисть, которая висит перед лицом. Если место недостижимо, ставит как можно ближе и сообщает промах.',
    inputSchema: {
      side: z.enum(['L', 'R']).describe('Рука модели'),
      target: z.union([z.enum(PLACES), z.object({ bone: z.string().describe('Например Spine0, Pelvis, Head, R_Thigh'), offset: z.array(z.number().min(-150).max(150)).length(3).describe('Сантиметры по осям кости: к левому боку модели, вверх, вперёд') })])
        .describe('Готовое место (hip, thigh, cheek — на стороне этой руки) или точка относительно кости'),
      palm: z.enum(['in', 'out', 'keep']).default('in').describe('in — ладонью к телу, out — тыльной стороной, keep — разворот не важен'),
      keep_photo: z.boolean().optional().describe('true — держать локоть и предплечье как на фото, место при этом приблизительное; false — подбирать свободно. По умолчанию держится, если поза с фото и кисть так дотягивается до места'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ side, target, palm, keep_photo }) => app.run(async page => {
    const r: { held: boolean; gap: number; miss: number; changed: Record<string, number>; clash: Clash[] } = await page.evaluate(a => window.__poseform.placeHand(...a), [side, target, palm, keep_photo] as const)
    const placed = r.held && r.gap <= 3 ? `Рука сохранила вид с фото: до поверхности ${Math.max(0, r.gap).toFixed(1)} см, от середины места ${r.miss.toFixed(1)} см. Остаток закроет press_hand.`
      : `${r.miss < 3 ? 'Кисть на месте' : 'До места не дотянулась'}: промах ${r.miss.toFixed(1)} см.${r.held ? '' : await page.evaluate(() => window.__poseform.status().base) === 'known' ? ' Вид руки с фото не сохранён, сверьте compare_reference.' : ''}`
    return text(`${placed}\nРегуляторы: ${json(r.changed)}\n${describeClashes(r.clash)}`)
  }))

  server.registerTool('press_hand', {
    title: 'Прижать кисть к телу',
    description: 'Закрывает небольшой зазор между кистью и телом или одеждой, когда рука в целом стоит верно: чуть сдвигает руку и сгибает пальцы, пока ладонь и пальцы не лягут на поверхность. Место не выбирает: кисть ложится туда, где она ближе всего. Меняет регуляторы только этой руки и её пальцев одним шагом истории, печатает зазор каждого пальца до и после. Если кисть далеко, ничего не меняет: для этого place_hand.',
    inputSchema: {
      side: z.enum(['L', 'R']).describe('Рука модели'),
      reach: z.number().min(1).max(12).default(5).describe('Наибольший зазор в сантиметрах, который можно закрыть. Чем он больше, тем сильнее сдвинется рука'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ side, reach }) => app.run(async page => {
    const r: Pressed = await page.evaluate(a => window.__poseform.pressHand(...a), [side, reach] as const)
    return text(describePressed(r))
  }))

  server.registerTool('sit_on_floor', {
    title: 'Посадить на пол',
    description: 'Опускает таз сидящей фигуры на пол, когда сиденье висит, а на полу только стопы: так бывает после переноса с фото. Чуть отклоняет таз и всё тело, сгибает колени и стопы, пока сиденье и стопы не окажутся на одной высоте; направление груди и головы почти сохраняет. Заметно поднятую стопу не опускает. Один шаг истории. Стоящую, лежащую позу, присед и позу на стуле не меняет, а сообщает об ошибке. Колени могут сдвинуться к рукам: после вызова проверьте check_intersections.',
    inputSchema: {},
    annotations: { destructiveHint: false, openWorldHint: false },
  }, () => app.run(async page => text(describeSeated(await page.evaluate(() => window.__poseform.sitOnFloor()) as Seated))))

  server.registerTool('resolve_intersections', {
    title: 'Убрать пересечения рук',
    description: 'Выводит кисти и предплечья из тела, одежды и другой руки, как можно меньше меняя позу: подбирает регуляторы и проверяет результат всей сеткой. На позе с фото сохраняет вид руки с ракурса главного фото и двигает её в основном по глубине: рука, которая обхватывает голени, выходит перед ними, а не поверх коленей; при этом может податься вперёд ключица. Один шаг истории. Касания (до 3% части или 0,7 см) оставляет. Ноги не двигает.',
    inputSchema: { side: z.enum(['L', 'R', 'both']).default('both') },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, ({ side }) => app.run(async page => {
    const r: Resolved = await page.evaluate(s => window.__poseform.resolveIntersections(s), side === 'both' ? ['L', 'R'] : [side])
    return text(describeResolved(r))
  }))
}
