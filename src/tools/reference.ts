// Tools that work with photos: recognition, comparing and fitting.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { z } from 'zod'
import { MIME } from '../model-files.ts'
import { describeEvaluation, describeFaceRefined, describeMatch, describeRefined, photoPoints, weakJoints, type Evaluation, type FaceRefined, type RawPhoto, type Refined, type SeatContact, type ViewMatch } from '../report.ts'
import { write, type Studio } from './shared.ts'

type Photo = RawPhoto & { message: string }

/** Degrees. Renders of one pose give 1–3, of different poses 3–6: two photos can hide a difference in the unknown depth. */
const MISMATCH = 5

function describePhoto(photo: Photo) {
  const { name, recognised, message, view } = photo, weak = weakJoints(photo)
  if (!recognised) return `${name}: не использовано. ${message}`
  if (!view) return `${name}: плечи не видны, взята только мимика, если она лучше, чем на других фото.`
  return `${name}: ракурс ${view.yaw}°, наклон камеры ${view.pitch}°, расхождение ${view.mismatch}°${view.mismatch >= MISMATCH ? ' — многовато: возможно, поза на фото разная или перепутаны стороны тела' : ''}${weak}`
}

async function readPhotos(path: string | string[], yaws?: number[]) {
  const paths = [path].flat()
  if (yaws && yaws.length !== paths.length) throw new Error(`Углов ${yaws.length}, а фото ${paths.length}: нужен один угол на фото`)
  return Promise.all(paths.map(async p => {
    const file = p, mime = MIME[extname(file).toLowerCase()]
    if (!mime) throw new Error(`${basename(file)}: нужен JPG, PNG, WebP или AVIF`)
    return { data: (await readFile(file)).toString('base64'), mime, name: basename(file) }
  }))
}

const photoPaths = z.union([z.string(), z.array(z.string()).min(1).max(8)])
const yawList = z.array(z.number().min(-360).max(360))

export function registerReference(server: McpServer, studio: Studio) {
  const { app, sources, text } = studio
  const given = (path: string | string[]) => [path].flat().map(p => studio.path(p))
  server.registerTool('load_reference', {
    title: 'Поза с фото',
    description: 'Распознаёт позу, кисти и мимику человека на фото и переносит на модель. Несколько фото одной и той же позы с разных сторон объединяются: так точнее глубина и видны закрытые части тела. Модель повёрнута так, как на первом фото, и стоит вертикально. Ракурс и наклон камеры подходят для yaw и pitch в render. Сверьте ракурсы в ответе с настоящими: малое расхождение не доказывает, что позы одинаковы. После переноса мимика по умолчанию подгоняется по точкам лица: так улыбка и брови не теряются, когда оценки MediaPipe слабее картинки. Фото остаются на компьютере, но модели MediaPipe скачиваются из интернета. Ручные правки сохраняются поверх новой позы. После переноса вызовите check_pose и исправьте сломанное.',
    inputSchema: {
      path: photoPaths.describe('JPG, PNG, WebP или AVIF: один путь или список до 8 ракурсов, первым — главный'),
      yaws: yawList.optional().describe('Известные углы камер в градусах, по одному на фото, как yaw в render: 0 спереди, 90 с её левого бока. Тогда ракурсы не подбираются, ищется только наклон камеры'),
      transfer: z.boolean().default(true).describe('false — только распознать'),
      fit_face: z.boolean().default(true).describe('После переноса подогнать мимику по точкам лица на фото. false — оставить только оценки MediaPipe'),
      save_points: z.string().optional().describe('Сохранить в .json найденные точки: 2D, 3D и уверенность по каждому фото'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ path, yaws, transfer, fit_face, save_points, overwrite }) => app.run(async page => {
    const files = await readPhotos(given(path), yaws), target = save_points && await studio.target(save_points, '.json', overwrite)
    const { photos, transferred, joints }: { photos: Photo[]; transferred: boolean; joints?: number[][] } = await page.evaluate(([f, t, y]) => window.__poseform.reference(f, t, y ?? undefined), [files, transfer, yaws ?? null] as const)
    const report = photos.length === 1 && !yaws ? photos[0].message + (photos[0].recognised ? weakJoints(photos[0]) : '') : photos.map(describePhoto).join('\n')
    if (!photos.some(p => p.recognised)) throw new Error(`Поза не перенесена. ${report}`)
    sources.photoFiles = given(path)
    if (target) await write(target, JSON.stringify(photoPoints(photos, joints), null, 1))
    const off: { side: string; gap: number }[] = transferred ? await page.evaluate(() => window.__poseform.handsOffFace()) : []
    const hands = off.map(h => `
Кисть ${h.side} на фото у лица, а на модели в ${h.gap.toFixed(0)} см от него: по фото глубина не видна. Если она касается лица, вызовите place_hand с side: "${h.side}" и target: "cheek" (или chin, forehead), затем press_hand.`).join('')
    const seat: SeatContact | null = transferred ? await page.evaluate(() => window.__poseform.footContact().seat) : null
    const sits = seat?.floats ? `\nПоза сидячая, но сиденье висит в ${seat.gap.toFixed(0)} см над полом. Если человек сидит на полу, вызовите sit_on_floor до правки рук.` : ''
    let face = ''
    if (transferred && fit_face && photos.some(p => p.expression)) {
      try { face = '\n' + describeFaceRefined(await page.evaluate(() => window.__poseform.refineFace()) as FaceRefined) }
      catch (e) { face = `\nМимика не подогнана: ${(e as Error).message}` }
    }
    return text(`${report}${target ? `\nТочки сохранены: ${target}` : ''}\n${transferred ? 'Поза перенесена на модель.' : 'Поза не переносилась.'}${sits}${hands}${face}`)
  }))

  server.registerTool('evaluate_reference', {
    title: 'Ошибка позы по фото',
    description: 'Рендерит модель с ракурсов фото, распознаёт её тем же детектором и сравнивает: углы костей в градусах, положение суставов в процентах длины торса, отдельно разница пропорций. Без path берёт фото последнего load_reference. С path и без yaws первое фото считается снятым спереди (yaw 0). Позу не меняет. Одинаковые ошибки распознавания на фото и рендере цифры не покажут: проверяйте и compare_reference.',
    inputSchema: {
      path: photoPaths.optional().describe('Другие фото; они распознаются, но поза с них не переносится'),
      yaws: yawList.optional().describe('Известные углы камер для path'),
      save_path: z.string().optional().describe('Сохранить все числа в .json'), overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ path, yaws, save_path, overwrite }) => app.run(async page => {
    if (yaws && !path) throw new Error('yaws передаются вместе с path')
    const target = save_path && await studio.target(save_path, '.json', overwrite)
    if (path) {
      const r: { photos: Photo[] } = await page.evaluate(([f, y]) => window.__poseform.reference(f, false, y ?? undefined), [await readPhotos(given(path), yaws), yaws ?? null] as const)
      if (!r.photos.some(p => p.recognised)) throw new Error('На этих фото человек не найден')
    }
    const result: Evaluation = await page.evaluate(() => window.__poseform.evaluate())
    if (target) await write(target, JSON.stringify(result, null, 1))
    return text(describeEvaluation(result) + (target ? `\nСохранено: ${target}` : ''))
  }))

  server.registerTool('compare_reference', {
    title: 'Модель рядом с фото',
    description: 'Картинка: фото последнего load_reference и модель с тех же ракурсов, в одном масштабе и месте. side — фото сверху, модель снизу; overlay — полупрозрачная модель поверх фото. Зелёные линии — суставы на фото, оранжевые — на модели; в подписи средняя ошибка углов.',
    inputSchema: {
      mode: z.enum(['side', 'overlay']).default('side'), lines: z.boolean().default(true).describe('Линии суставов'),
      width: z.number().int().min(128).max(1024).default(320).describe('Ширина одного кадра'), height: z.number().int().min(128).max(1024).default(480).describe('Высота одного кадра'),
      save_path: z.string().optional().describe('Также сохранить картинку в .jpg'), overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ save_path, overwrite, ...o }) => app.run(async page => {
    const file = save_path && await studio.target(save_path, '.jpg', overwrite)
    const shot: { data: string; width: number; height: number; result: Evaluation } = await page.evaluate(a => window.__poseform.picture(a), o)
    if (file) await write(file, Buffer.from(shot.data, 'base64'))
    const result = text(`${shot.width}×${shot.height}. ${describeEvaluation(shot.result, true)}${file ? `\nСохранено: ${file}` : ''}`)
    result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
    return result
  }))

  server.registerTool('match_view', {
    title: 'Ракурс как на фото',
    description: 'Ищет yaw и pitch, с которых торс текущей модели виден примерно как на фото последнего load_reference. Руки и ноги не сравнивает: позы могут отличаться. Позу не меняет. С path сначала распознаёт фото без переноса. Найденные углы подходят для render. compare_reference по-прежнему снимает модель с ракурса самого фото.',
    inputSchema: {
      path: photoPaths.optional().describe('Другие фото; они распознаются, поза с них не переносится'),
      yaws: yawList.optional().describe('Известные углы камер для path'),
      save_path: z.string().optional().describe('Сохранить картинку: фото и модель с найденного ракурса'), overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ path, yaws, save_path, overwrite }) => app.run(async page => {
    if (yaws && !path) throw new Error('yaws передаются вместе с path')
    const file = save_path && await studio.target(save_path, '.jpg', overwrite)
    if (path) {
      const r: { photos: Photo[] } = await page.evaluate(([f, y]) => window.__poseform.reference(f, false, y ?? undefined), [await readPhotos(given(path), yaws), yaws ?? null] as const)
      if (!r.photos.some(p => p.recognised)) throw new Error('На этих фото человек не найден')
    }
    const shot: { data: string; width: number; height: number; result: ViewMatch } = await page.evaluate(() => window.__poseform.matchPicture())
    if (file) await write(file, Buffer.from(shot.data, 'base64'))
    const result = text(`${shot.width}×${shot.height}. ${describeMatch(shot.result)}${file ? `\nСохранено: ${file}` : ''}`)
    result.content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' })
    return result
  }))

  server.registerTool('refine_face_to_reference', {
    title: 'Подогнать мимику по фото',
    description: 'Подбирает регуляторы лица так, чтобы детектор видел на модели ту же улыбку, брови, веки и взгляд, что на фото. Каждый шаг проверяется рендером; если лучше не стало, лицо не меняется. Один шаг истории. Без path берёт лицо последнего load_reference. Нужен, когда оценки MediaPipe слабее видимой мимики, в том числе на рисованных и игровых лицах.',
    inputSchema: {
      path: z.string().optional().describe('Другое фото лица; поза тела с него не переносится'),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ path }) => app.run(async page => {
    const file = path ? (await readPhotos(given(path)))[0] : null
    const result: FaceRefined = await page.evaluate(f => window.__poseform.refineFace(f ?? undefined), file)
    return text(describeFaceRefined(result))
  }))

  server.registerTool('refine_to_reference', {
    title: 'Довести по фото',
    description: 'Подбирает регуляторы руки или ноги так, чтобы детектор видел модель как на фото последнего load_reference. Каждый шаг проверяется рендером; если лучше не стало, поза не меняется. Один шаг истории. Доводит направления костей; разворот ладони и пальцы не трогает. Точнее всего с несколькими ракурсами: по одному фото глубина остаётся догадкой.',
    inputSchema: {
      region: z.enum(['arm', 'forearm', 'leg', 'foot']).describe('arm — плечо и локоть, forearm — только предплечье, leg — вся нога со стопой, foot — только стопа'),
      side: z.enum(['L', 'R', 'both']),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, ({ region, side }) => app.run(async page => {
    const r: Refined = await page.evaluate(([a, s]) => window.__poseform.refine(a, s), [region, side === 'both' ? ['L', 'R'] : [side]] as const)
    return text(describeRefined(r))
  }))
}
