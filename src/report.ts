// Turns the numbers of the pose into short text for the agent.
type V = number[]
export type Skeleton = Record<string, { at: V; front: V; side: V; up: V }>
export interface Effect { id: string; label: string; unit: string; value: number; joint: string; moved: V }
export interface RawPhoto {
  name: string; recognised: boolean; view?: { yaw: number; pitch: number; mismatch: number } | null
  size?: number[]; landmarks?: V[]; visibility?: number[]; world?: V[]
  hands?: { left?: V[]; right?: V[]; leftWorld?: V[]; rightWorld?: V[] }; expression?: Record<string, number>; head?: V
}

const DEG = 180 / Math.PI, sub = (a: V, b: V) => a.map((v, i) => v - b[i]), dot = (a: V, b: V) => a.reduce((s, v, i) => s + v * b[i], 0)
const unit = (a: V) => a.map(v => v / (Math.hypot(...a) || 1)), deg = (v: number) => `${Math.round(v * DEG) || 0}°`
const cm = (at: V) => `(${at.map(v => Math.round(v * 100) || 0).join(', ')})`

/** Which joint shows best what the controls of a body part do; the second one is for controls that turn in place. */
export const ENDS: Record<string, [string, string?]> = {
  root: ['CAS_NoseTip'], hips: ['CAS_NoseTip'], lower: ['CAS_NoseTip'], middle: ['CAS_NoseTip'], chest: ['CAS_NoseTip'], neck: ['CAS_NoseTip'], head: ['CAS_NoseTip'],
  collar: ['Hand'], arm: ['Hand'], elbow: ['Hand', 'Thumb2'], palm: ['Mid2', 'Thumb2'],
  Thumb: ['Thumb2'], Index: ['Index2'], Mid: ['Mid2'], Ring: ['Ring2'], Pinky: ['Pinky2'],
  thigh: ['Foot', 'Toe'], knee: ['Foot', 'Toe'], foot: ['Toe'],
}

const LIMBS = [['UpperArm', 'Forearm', 'плечо'], ['Forearm', 'Hand', 'предплечье'], ['Hand', 'Mid0', 'кисть'], ['Thigh', 'Calf', 'бедро'], ['Calf', 'Foot', 'голень'], ['Foot', 'Toe', 'стопа']]
const BENDS: Record<string, [string, string]> = { Forearm: ['UpperArm', 'локоть'], Hand: ['Forearm', 'запястье'], Calf: ['Thigh', 'колено'] }
const FINGERS = ['Thumb', 'Index', 'Mid', 'Ring', 'Pinky']

function direction(v: V) {
  const [x, y, z] = unit(v), tilt = Math.asin(Math.max(-1, Math.min(1, y)))
  return Math.abs(tilt * DEG) > 85 ? `вертикально ${y > 0 ? 'вверх' : 'вниз'}` : `азимут ${deg(Math.atan2(x, z))}, наклон ${deg(tilt)}`
}

export function describePose(s: Skeleton, fingers = false) {
  const lines = ['Координаты в сантиметрах: x — вправо на виде front, y — вверх от пола, z — к камере front.',
    'Азимут: 0 — к камере front, 90 — вправо на этом виде. Наклон: 90 — вверх, −90 — вниз.', '']
  for (const [bone, title] of [['Pelvis', 'таз'], ['Spine2', 'грудь'], ['Head', 'голова']]) {
    const b = s[bone], roll = Math.atan2(b.side[1], b.up[1])
    lines.push(`${bone} (${title}): ${cm(b.at)}, смотрит: ${direction(b.front)}, завал вбок ${deg(roll)}`)
  }
  for (const side of ['L', 'R']) {
    const along = (bone: string) => { const next = LIMBS.find(l => l[0] === bone)![1]; return unit(sub(s[`${side}_${next}`].at, s[`${side}_${bone}`].at)) }
    lines.push('')
    for (const [bone, , title] of LIMBS) {
      const bend = BENDS[bone]
      if (bone === 'Foot') { lines.push(`${side}_Foot (стопа): ${cm(s[`${side}_Foot`].at)}, носок смотрит: ${direction(s[`${side}_Foot`].front)} (0 — подошва параллельна полу)`); continue }
      lines.push(`${side}_${bone} (${title}): ${cm(s[`${side}_${bone}`].at)}, ${direction(along(bone))}${bend ? `, ${bend[1]} согнут на ${deg(Math.acos(Math.max(-1, Math.min(1, dot(along(bone), along(bend[0]))))))}` : ''}`)
    }
    if (fingers) for (const f of FINGERS) lines.push(`${side}_${f}: ${[0, 1, 2].map(i => cm(s[`${side}_${f}${i}`].at)).join(' → ')}`)
  }
  return lines.join('\n')
}

const WAYS = [['к левому боку модели', 'к правому боку модели'], ['вверх', 'вниз'], ['вперёд', 'назад']]
/** A shift in centimetres in words, the largest part first. */
const shift = (v: V, least = .3) => v.map((x, i) => ({ size: Math.abs(x), word: WAYS[i][x > 0 ? 0 : 1] })).filter(p => p.size >= least).sort((a, b) => b.size - a.size).map(p => `${p.word} ${p.size.toFixed(1)}`).join(', ')

export interface FootContact { side: 'L' | 'R'; gap: number; heel: number; toe: number; ankle: number; touch: boolean; stance: 'sole' | 'toe' | 'heel' | 'edge' | 'air'; verts: number }
/** sits: folded up with the trunk behind the feet, so only a seat on the floor can hold it; floats: and the seat is in the air. */
export interface SeatContact { gap: number; touch: boolean; sits: boolean; floats: boolean }
export interface GroundContact { feet: FootContact[]; seat: SeatContact; floor: number; support: string; height: number; hints: string[] }
const STANCE: Record<FootContact['stance'], string> = { sole: 'подошва', toe: 'носок', heel: 'пятка', edge: 'ребро', air: 'нет' }
const floating = (seat: SeatContact) => `поза сидячая, но сиденье висит в ${seat.gap.toFixed(1)} см над полом. Посадит sit_on_floor`
export function describeContact({ feet, seat, floor, support, height, hints }: GroundContact, side: 'L' | 'R' | 'both' = 'both') {
  const shown = feet.filter(f => side === 'both' || f.side === side)
  const line = (f: FootContact) => {
    if (!f.verts) return `${f.side}: на сетке нет вершин стопы.`
    const hold = f.touch ? `касается, опора ${STANCE[f.stance]}` : 'не касается, стопа в воздухе'
    return `${f.side}: ${hold}, зазор ${f.gap.toFixed(1)} см, пятка ${f.heel.toFixed(1)}, носок ${f.toe.toFixed(1)}, лодыжка ${f.ankle.toFixed(1)}`
  }
  const standing = feet.filter(f => f.touch).map(f => f.side)
  const hold = standing.length === 2 ? 'Обе стопы касаются пола.' : standing.length === 1 ? `Пол держит стопа ${standing[0]}.` : 'Ни одна стопа не касается пола.'
  return [
    `Пол: нижняя точка сетки ${floor.toFixed(1)} см${support ? ` (${support})` : ''}. Высота тела ${height} см.`,
    ...shown.map(line),
    hold,
    ...(side !== 'both' || !seat.sits ? [] : [seat.floats ? `Таз: ${floating(seat)}` : `Таз: сидит на полу, зазор ${seat.gap.toFixed(1)} см.`]),
    ...hints.filter(h => side === 'both' || h.includes(` ${side} `)),
  ].join('\n')
}

/** matters: resolve_intersections would move the arm for it. */
export interface Clash { part: string; into: string; near: string; share: number; depth: number; matters: boolean; way: V | null }
const clashLine = (c: Clash) => `${c.part} → ${c.into} (у ${c.near}): внутри ${Math.round(c.share * 100)}%, глубина до ${c.depth.toFixed(1)} см, ${c.way ? `освободится, если сдвинуть: ${shift(c.way)} см` : 'простым сдвигом до 16 см не освободить'}`
export function describeClashes(list: Clash[]) {
  const real = list.filter(c => c.depth >= .7)
  if (!real.length) return list.length ? 'Пересечений нет, есть только касания до 0,7 см.' : 'Пересечений нет.'
  return ['Пересечения:', ...real.map(clashLine)].join('\n')
}

export interface PoseIssue {
  bone: string; kind: string; side: string; axis: string; value: number; least: number; most: number; over: number; broken: boolean
  weight: string; fix: { id: string; value: number } | null; face?: boolean; unit?: '°' | 'мм'
}
export interface PoseCheck { found: PoseIssue[]; checked: number; part?: 'all' | 'body' | 'face'; faceChecked?: number; view?: { yaw: number; pitch: number }; scattered?: boolean }
const PARTS_RU: Record<string, string> = { Spine0: 'поясница', Spine1: 'спина', Spine2: 'грудь', Neck: 'шея', Head: 'голова', Gaze: 'голова вместе с шеей', Clavicle: 'ключица', UpperArm: 'плечо', Shoulder: 'дельта и подмышка', Reach: 'плечо', Forearm: 'локоть', Hand: 'запястье', Thigh: 'бедро', Calf: 'колено', Foot: 'лодыжка',
  Thumb0: 'основание большого пальца', Thumb1: 'средний сустав большого пальца', Thumb2: 'кончик большого пальца', Finger0: 'основание пальца', Finger1: 'средний сустав пальца', Finger2: 'кончик пальца' }
const HINGES = ['Forearm', 'Calf', 'Finger1', 'Finger2', 'Thumb1', 'Thumb2']
const FACE_RU: Record<string, string> = { Jaw: 'челюсть', Eye: 'глаз', Eyes: 'оба глаза', UpLid: 'верхнее веко', LoLid: 'нижнее веко', Lids: 'оба века', Brow: 'бровь',
  InBrow: 'внутренний край брови', MidBrow: 'середина брови', OutBrow: 'внешний край брови', Cheek: 'щека', Squint: 'скула под глазом', NoseTip: 'кончик носа', Nostril: 'ноздря',
  Mouth: 'уголок рта', UpLip: 'верхняя губа', LoLip: 'нижняя губа', SideUpLip: 'бок верхней губы', SideLoLip: 'бок нижней губы', Lips: 'губы',
  UpperMouthArea: 'верхняя часть рта', LowerMouthArea: 'нижняя часть рта', Other: 'кость формы лица' }
function faceMove({ kind, side, axis, value, least }: PoseIssue) {
  const up = value > 0, two = (a: string, b: string) => up ? a : b
  switch (axis) {
    case 'open': return two('открыта', 'вдавлена вверх')
    case 'yaw': return `${kind === 'Jaw' ? 'повёрнута' : 'взгляд'} к ${two('левому', 'правому')} боку модели`
    case 'pitch': return `взгляд ${two('вверх', 'вниз')}`
    case 'roll': return 'завал вбок'
    case 'close': return two('закрыто сверх предела', 'раскрыто слишком широко')
    case 'apart': return value < least ? 'глаза сведены к носу' : 'глаза расходятся в стороны'
    case 'split': return 'глаза смотрят на разную высоту'
    case 'kink': return `излом брови, середина ${two('выше', 'ниже')} краёв`
    case 'gap': return two('губы разведены без челюсти', 'губы вдавлены друг в друга')
    case 'skew': return 'нижняя губа сдвинута вбок от верхней'
    case 'shift': return 'сдвиг с места'
    case 'turn': return kind.endsWith('Lid') ? 'поворот мимо оси века' : 'поворот'
    case 'x': return `сдвиг ${side ? two('наружу', 'к середине лица') : `к ${two('левому', 'правому')} боку модели`}`
    case 'y': return `сдвиг ${two('вверх', 'вниз')}`
    default: return `сдвиг ${two('вперёд', 'назад')}`
  }
}
function faceLine(f: PoseIssue, scattered = false) {
  const u = f.unit === '°' ? '°' : ' мм'
  const advice = scattered ? '' : f.fix ? `Вернёт в норму ${f.fix.id}: ${f.fix.value}` : f.weight ? `Одним регулятором не исправить; ближе к спокойному лицу — уменьшить ${f.weight}`
    : 'Регулятором не исправить: искажение записано в костях файла. Возьмите лицо из другого файла через apply_parts с parts: ["face"] или поправьте кость в исходнике'
  return `${f.bone} (${FACE_RU[f.kind]}): ${faceMove(f)} ${Math.round(f.value)}${u}, норма ${f.least}..${f.most}${u}.${advice && ' ' + advice}`
}
/** Bends, twists and shifts of one joint or face bone in a line, with the control that puts it right. */
function issueLine(f: PoseIssue, scattered = false) {
  const { kind, axis, value, least } = f
  const what = axis === 'back' ? 'рука уведена назад' : axis === 'twist' ? 'скрутка вокруг кости' : axis === 'side' ? (HINGES.includes(kind) ? 'сгиб вбок' : 'отклонение вбок')
    : value < least && HINGES.includes(kind) ? 'выгнут в обратную сторону' : 'сгиб'
  return f.face ? faceLine(f, scattered) : `${f.bone} (${PARTS_RU[f.kind]}): ${what} ${Math.round(f.value)}°, норма ${f.least}..${f.most}°. ${f.fix ? `Вернёт в норму ${f.fix.id}: ${f.fix.value}` : `Одним регулятором не исправить; ближе к исходной позе — уменьшить ${f.weight}`}`
}
/** Advice that belongs to the whole list of issues, not to one line. */
function poseTips({ found, view, scattered }: Pick<PoseCheck, 'found' | 'view' | 'scattered'>) {
  const lines: string[] = []
  if (found.some(f => f.kind === 'Calf' && f.axis === 'side')) lines.push('Колено сгибается только вперёд-назад. Если нога развёрнута наружу, поворачивать нужно бедро (thigh_*_twist), а не гнуть колено вбок.')
  if (found.some(f => f.kind === 'Shoulder')) lines.push('Плечо скручено, а ShoulderTwist почти не снимает скрутку, поэтому сетку пережимает у подмышки. Регулятора у ShoulderTwist нет: уменьшите arm_*_roll и верните кисть на место локтем (elbow_*) или поверните ShoulderTwist в .blend в обратную сторону.')
  if (found.some(f => f.kind === 'Gaze')) lines.push('Наклон или поворот поделён между шеей и головой, и вместе он слишком велик. На портретах распознавание иногда ошибается с положением корпуса: проверьте тело целиком.')
  if (scattered) lines.push('Много костей лица сдвинуто сразу: обычно так бывает, когда лицо в файле записано от другой головы или другого рига. Сбросить сдвиги — face: 0; взять другое лицо — apply_parts с parts: ["face"].')
  if (view && found.some(f => f.face)) lines.push(`Лицо анфас: render с focus { region: "head" } и views [{ yaw: ${view.yaw}, pitch: ${view.pitch} }].`)
  return lines
}
export function describePoseCheck({ found, checked, part = 'all', faceChecked, view, scattered }: PoseCheck) {
  const faceCount = faceChecked === undefined ? '' : ` и ${faceChecked} костей лица`
  if (!found.length) return part === 'face' ? `Искажений лица нет, проверено ${faceChecked} костей лица, шея и голова. Мимика в пределах нормы, но на сходство с фото это не указывает.`
    : `Сломанных и перекрученных суставов нет, проверено ${checked}${faceCount}. Углы в пределах нормы, но на естественность всей позы это не указывает.`
  const line = (f: PoseIssue) => issueLine(f, scattered)
  const broken = found.filter(f => f.broken), odd = found.filter(f => !f.broken), lines: string[] = []
  if (broken.length) lines.push(`Сломано (${broken.length}):`, ...broken.map(line))
  if (odd.length) lines.push(`На границе нормы (${odd.length}), проверьте рендером:`, ...odd.map(line))
  lines.push(...poseTips({ found, view, scattered }))
  return [...lines, `Проверено суставов: ${checked}${faceChecked === undefined ? '' : `, костей лица: ${faceChecked}`}. Подсказки считаны по одной: после правки проверьте снова.`].join('\n')
}

export interface PoseParts { pose: PoseCheck; clashes: Clash[]; contact: GroundContact }
export type Problem = { severity: 'error' | 'warning' } & ({ about: 'joint'; issue: PoseIssue } | { about: 'clash'; clash: Clash } | { about: 'foot'; foot: FootContact } | { about: 'seat'; seat: SeatContact })
/** A foot this close to the floor, in centimetres, was most likely meant to stand on it. */
const HOVER = 2
/**
 * All the checks as one list: errors before warnings, then in the order to fix them, joints before intersections, the worst first.
 * There is no total score on purpose: a broken wrist must not be made up for by well placed feet.
 */
export function evaluatePose({ pose, clashes, contact }: PoseParts): { valid: boolean; problems: Problem[] } {
  const problems: Problem[] = [
    ...pose.found.map(issue => ({ severity: issue.broken ? 'error' as const : 'warning' as const, about: 'joint' as const, issue })),
    ...clashes.filter(c => c.depth >= .7).sort((a, b) => b.share * b.depth - a.share * a.depth)
      .map(clash => ({ severity: clash.matters ? 'error' as const : 'warning' as const, about: 'clash' as const, clash })),
    ...contact.feet.filter(f => f.verts && !f.touch && f.gap <= HOVER).map(foot => ({ severity: 'warning' as const, about: 'foot' as const, foot })),
    ...(contact.seat.floats ? [{ severity: 'warning' as const, about: 'seat' as const, seat: contact.seat }] : []),
  ]
  const errors = problems.filter(p => p.severity === 'error')
  return { valid: !errors.length, problems: [...errors, ...problems.filter(p => p.severity === 'warning')] }
}

export function describeQuality(parts: PoseParts) {
  const { pose, contact } = parts, { valid, problems } = evaluatePose(parts)
  const line = (p: Problem) => p.about === 'joint' ? issueLine(p.issue, pose.scattered) : p.about === 'clash' ? clashLine(p.clash) : p.about === 'seat' ? `Pelvis: ${floating(p.seat)}`
    : `${p.foot.side}_Foot: стопа висит в ${p.foot.gap.toFixed(1)} см над полом. Если она должна стоять, опустите её и проверьте check_contact`
  const list = (severity: Problem['severity'], title: string) => { const own = problems.filter(p => p.severity === severity); return own.length ? [`${title} (${own.length}):`, ...own.map(line)] : [] }
  const foot = (f: FootContact) => `${f.side} ${!f.verts ? 'без сетки' : f.touch ? STANCE[f.stance] : `в воздухе, ${f.gap.toFixed(1)} см`}`
  return [
    `valid: ${valid}. ${problems.length ? '' : 'Проблем не найдено.'}`.trim(),
    ...list('error', 'Ошибки'), ...list('warning', 'Предупреждения, проверьте рендером'),
    ...poseTips(pose),
    ...(problems.some(p => p.about === 'clash' && p.clash.matters && /кисть|предплечье/.test(p.clash.part)) ? ['Кисти и предплечья выводит из тела resolve_intersections: вызывайте его последним, после правки суставов.'] : []),
    `Опора стоп: ${contact.feet.map(foot).join('; ')}.${contact.seat.sits ? ` Таз: ${contact.seat.touch ? 'на полу' : `в ${contact.seat.gap.toFixed(1)} см над полом`}.` : ''}`,
    `Проверено: суставов ${pose.checked}, костей лица ${pose.faceChecked ?? 0}, пересечения рук и ног, опора стоп. Равновесие, сходство с фото и замысел не проверяются: смотрите рендер.`,
  ].join('\n')
}

export interface Pressed { side: string; back: boolean; before: Record<string, number>; after: Record<string, number>; moved: number; turned: number[]; changed: Record<string, number>; clash: Clash[] }
export function describePressed({ side, back, before, after, moved, turned, changed, clash }: Pressed) {
  const n = (v: number) => (Math.round(v * 10) / 10 || 0).toFixed(1), off = Object.keys(after).filter(k => after[k] > .7)
  return [
    Object.keys(changed).length ? `${side}: кисть сдвинулась на ${n(moved)} см. Повернулись: плечо на ${turned[0].toFixed(0)}°, предплечье на ${turned[1].toFixed(0)}°, кисть на ${turned[2].toFixed(0)}°.` : `${side}: кисть уже лежит на теле, поза не изменена.`,
    `До тела, см (минус — внутри): ${Object.keys(after).map(k => `${k} ${n(before[k])} → ${n(after[k])}`).join(', ')}.`,
    ...(off.length ? [`Не касаются: ${off.join(', ')}.`] : []),
    ...(back ? ['Кисть повёрнута к телу тыльной стороной: прижата ею, а не ладонью.'] : []),
    `Регуляторы: ${JSON.stringify(changed)}`, describeClashes(clash),
  ].join('\n')
}

export interface Seated { before: { seat: number; feet: Record<string, number> }; after: { seat: number; feet: Record<string, number> }; planted: string[]; changed: Record<string, number>; clash: Clash[] }
export function describeSeated({ before, after, planted, changed, clash }: Seated) {
  const n = (v: number) => v.toFixed(1), raised = Object.keys(after.feet).filter(s => !planted.includes(s))
  return [
    Object.keys(changed).length ? `До пола, см: таз ${n(before.seat)} → ${n(after.seat)}, ${planted.map(s => `стопа ${s} ${n(before.feet[s])} → ${n(after.feet[s])}`).join(', ')}.` : 'Поза уже сидит на полу и не изменена.',
    ...(raised.length ? [`Поднятая стопа ${raised.join(', ')} не опускалась.`] : []),
    ...(after.seat > 1.5 ? ['Полностью посадить не удалось: проверьте сгиб коленей и таза.'] : []),
    `Регуляторы: ${JSON.stringify(changed)}`, describeClashes(clash),
  ].join('\n')
}

export interface Resolved { before: Clash[]; after: Clash[]; arms: { side: string; turned: number[]; changed: Record<string, number> }[] }
export function describeResolved({ before, after, arms }: Resolved) {
  if (!arms.length) return `Рукам двигаться не нужно. ${describeClashes(after)}`
  const share = (list: Clash[], part: string) => Math.round(100 * Math.max(0, ...list.filter(c => c.part === part).map(c => c.share)))
  return [...arms.map(({ side, turned, changed }) => Object.keys(changed).length
    ? `${side}: кисть внутри ${share(before, `${side} кисть`)}% → ${share(after, `${side} кисть`)}%, предплечье ${share(before, `${side} предплечье`)}% → ${share(after, `${side} предплечье`)}%. Повернулись: плечо на ${turned[0].toFixed(0)}°, предплечье на ${turned[1].toFixed(0)}°, кисть на ${turned[2].toFixed(0)}°.\nРегуляторы: ${JSON.stringify(changed)}`
    : `${side}: небольшой правкой освободить не удалось, рука оставлена как была.`), `Осталось. ${describeClashes(after)}`].join('\n')
}

export interface FaceRefined {
  better: boolean; photo: string; yaw: number; pitch: number; error: number[]
  before: { smile: number; brow: number; mouth: number } | null
  after: { smile: number; brow: number; mouth: number } | null
  target: { smile: number; brow: number; mouth: number } | null
  changed: Record<string, number>
}
export function describeFaceRefined({ better, photo, yaw, pitch, error, before, after, target, changed }: FaceRefined) {
  const n = (v: number | undefined) => v == null ? '—' : v.toFixed(3)
  const line = (label: string, key: 'smile' | 'brow' | 'mouth') => `${label}: фото ${n(target?.[key])}, модель ${n(before?.[key])} → ${n(after?.[key])}`
  const head = `Лицо сверено с ${photo}, камера yaw ${yaw}, pitch ${pitch}. Ошибка формы ${error[0].toFixed(3)} → ${error[1].toFixed(3)}.`
  if (!better) return `${head} Заметно лучше не стало, лицо не изменено.\n${line('улыбка', 'smile')}\n${line('бровь', 'brow')}`
  return [head, line('улыбка', 'smile'), line('бровь', 'brow'), line('рот', 'mouth'), `Регуляторы: ${JSON.stringify(changed)}`, 'Картинка важнее этих чисел: проверьте лицо рендером.'].join('\n')
}

export interface Refined { better: boolean; before: Record<string, number | null>; after: Record<string, number | null>; error: number[]; changed: Record<string, number>; clash: Clash[] }
export function describeRefined({ better, before, after, changed, clash }: Refined) {
  const n = (v: number | null | undefined) => v == null ? '—' : `${v.toFixed(1)}°`
  if (!better) return `Заметно лучше не стало, поза не изменена. Ошибка сейчас: ${Object.entries(before).map(([k, v]) => `${k} ${n(v)}`).join(', ')}.`
  return [`Средняя ошибка углов: ${Object.keys(before).map(k => `${k} ${n(before[k])} → ${n(after[k])}`).join(', ')}.`, `Регуляторы: ${JSON.stringify(changed)}`, describeClashes(clash)].join('\n')
}

export interface ViewMatch {
  photos: { name: string; yaw: number; pitch: number; error: number; alternates: { yaw: number; pitch: number; error: number }[] }[]
}
export function describeMatch({ photos }: ViewMatch) {
  const n = (v: number) => v.toFixed(2)
  return [
    ...photos.map(p => {
      const near = p.alternates.length ? ` Рядом: ${p.alternates.map(a => `yaw ${a.yaw}°, pitch ${a.pitch}°`).join('; ')}.` : ''
      return `${p.name}: yaw ${p.yaw}°, pitch ${p.pitch}°, ошибка торса ${n(p.error)}.${near}`
    }),
    'Поза не менялась. Это сторона обзора текущей модели, похожая на фото: руки и ноги могут не совпасть.',
    'Дальше render с этими yaw и pitch. Если поза на фото другая, compare_reference всё ещё снимает модель с ракурса самого фото.',
  ].join('\n')
}

export interface Evaluation {
  photos: { name: string; yaw: number; pitch: number; bones: Record<string, number>; joints: Record<string, { total: number; pose: number }>; angle: number | null; total: number | null; pose: number | null }[]
  proportions: Record<string, number>; missed: string[]
}
export function describeEvaluation({ photos, proportions, missed }: Evaluation, short = false) {
  const all = (pick: (p: Evaluation['photos'][number]) => number | null) => { const v = photos.map(pick).filter(x => x !== null); return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : '—' }
  const n = (v: number | null) => v === null ? '—' : v.toFixed(1)
  const head = `Средняя ошибка: углы костей ${all(p => p.angle)}°, суставы ${all(p => p.pose)}% торса без учёта пропорций (${all(p => p.total)}% вместе с ними).`
  const lost = missed.length ? `\nНа рендере с этих ракурсов модель не распозналась: ${missed.join(', ')}.` : ''
  if (short) return head + lost
  const names = [...new Set(photos.flatMap(p => Object.keys(p.bones)))]
  const bones = names.map(name => {
    const seen = photos.filter(p => name in p.bones), size = (p: typeof photos[number]) => Math.abs(p.bones[name]), worst = seen.reduce((a, b) => size(b) > size(a) ? b : a)
    return { name, mean: seen.reduce((s, p) => s + size(p), 0) / seen.length, worst, max: size(worst), count: seen.length }
  }).sort((a, b) => b.mean - a.mean)
  const built = Object.entries(proportions).filter(([k, r]) => k !== 'торс' && Math.abs(r - 1) >= .05).map(([k, r]) => `${k} ${r > 1 ? 'длиннее' : 'короче'} на ${Math.round(Math.abs(r - 1) * 100)}%`)
  return [head, 'Одно и то же распознавание само колеблется на 2–4°, меньшие ошибки не показательны.' + lost, '', 'По ракурсам (углы; суставы без пропорций / с ними):',
    ...photos.map(p => `${p.name}, yaw ${p.yaw}: ${n(p.angle)}°; ${n(p.pose)}% / ${n(p.total)}%`), '', 'По костям, от худших (среднее; максимум и где):',
    ...bones.map(b => `${b.name}: ${b.mean.toFixed(1)}°; ${b.max.toFixed(1)}° на ${b.worst.name}${b.count < photos.length ? ` (видно на ${b.count} из ${photos.length})` : ''}`), '',
    `Пропорции модели относительно торса: ${built.join(', ') || 'почти как на фото'}. Это не ошибка позы.`].join('\n')
}

const JOINTS: Record<string, string> = { Hand: 'кисть', Thumb2: 'большой палец', Mid2: 'кончик пальцев', Foot: 'стопа', Toe: 'носок', Head: 'голова', CAS_NoseTip: 'нос' }
export function describeEffects(list: Effect[]) {
  return ['Что даст +10 сейчас, в сантиметрах; стороны считаются от груди модели. Минус действует примерно наоборот, на больших углах направление меняется.', ...list.map(e => {
    const moved = shift(e.moved.map(v => v * 100))
    const joint = e.joint.replace(/^[LR]_/, '')
    return `${e.id} (${e.label}, сейчас ${e.value}): ${JOINTS[joint] ?? 'кончик пальца'} ${moved || 'почти не сдвигается'}`
  })].join('\n')
}

/** MediaPipe joints. */
const NAMES = ['nose', 'left_eye_inner', 'left_eye', 'left_eye_outer', 'right_eye_inner', 'right_eye', 'right_eye_outer', 'left_ear', 'right_ear', 'mouth_left', 'mouth_right',
  ...['shoulder', 'elbow', 'wrist', 'pinky', 'index', 'thumb', 'hip', 'knee', 'ankle', 'heel', 'foot_index'].flatMap(n => [`left_${n}`, `right_${n}`])]
const MAIN: Record<number, string> = { 11: 'левое плечо', 12: 'правое плечо', 13: 'левый локоть', 14: 'правый локоть', 15: 'левое запястье', 16: 'правое запястье', 23: 'левое бедро', 24: 'правое бедро',
  25: 'левое колено', 26: 'правое колено', 27: 'левая лодыжка', 28: 'правая лодыжка', 31: 'левый носок', 32: 'правый носок' }

export function weakJoints({ visibility }: RawPhoto) {
  const weak = visibility ? Object.entries(MAIN).filter(([i]) => visibility[+i] < .5) : []
  return weak.length ? `. Плохо видно: ${weak.map(([i, n]) => `${n} ${visibility![+i].toFixed(2)}`).join(', ')}` : ''
}

export function photoPoints(photos: RawPhoto[], joints?: V[]) {
  const named = (list?: V[]) => list && Object.fromEntries(NAMES.map((n, i) => [n, list[i]]))
  return {
    about: 'landmarks и hands.left/right: доли ширины и высоты фото, y вниз. world, hands.*World и merged: метры, x вправо и y вниз на фото, z от камеры. visibility: 0..1. merged — общая поза по всем фото, она повёрнута по первому фото и стоит вертикально.',
    photos: photos.map(({ name, recognised, view, size, landmarks, visibility, world, hands, expression, head }) => recognised
      ? { name, recognised, view, size, landmarks: named(landmarks), visibility: visibility && Object.fromEntries(NAMES.map((n, i) => [n, visibility[i]])), world: named(world), hands, expression, head }
      : { name, recognised }),
    merged: photos.length > 1 && joints ? Object.fromEntries(NAMES.map((n, i) => [n, joints[i]] as const).filter(([, p]) => p?.some(v => v))) : undefined,
  }
}
