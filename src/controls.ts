export type Value = number | boolean | string
export interface Control {
  id: string; key?: string; label: string; type: 'number' | 'boolean' | 'sex'
  min?: number; max?: number; unit?: string; options?: string[]
  group: string; region: string; regionTitle?: string; side: '' | 'L' | 'R'
  value: number | boolean; default: number | boolean
}

export const GROUPS = ['general', 'torso', 'arms', 'fingers', 'legs', 'face'] as const
export type Group = typeof GROUPS[number]
const TITLES: Record<string, Group> = {
  general: 'general', 'Корпус и голова': 'torso', 'Руки и кисти': 'arms', 'Пальцы': 'fingers', 'Ноги и стопы': 'legs', 'Лицо': 'face',
}
export const groupOf = (title: string): Group => TITLES[title] ?? 'general'

/** state.sex by index; custom exists only after load_model. */
export const SEX = ['female', 'male', 'custom']
export const show = (c: Control, v: unknown = c.value) => c.type === 'sex' ? SEX[Number(v)] : v as Value

/** Validates every requested change; throws one error listing all problems, so nothing is half-applied. */
export function resolve(controls: Control[], values: Record<string, Value>, relative = false) {
  const byId = new Map(controls.map(c => [c.id, c]))
  const changes: Record<string, number | boolean> = {}
  const errors: string[] = []
  for (const [name, value] of Object.entries(values)) {
    const ids = name.includes('_both_') ? ['L', 'R'].map(s => name.replace('_both_', `_${s}_`)) : [name]
    for (const id of ids) {
      const c = byId.get(id)
      if (!c) { errors.push(`${name}: нет такого регулятора${suggest(controls, name)}`); break }
      if (id in changes) { errors.push(`${id}: задан дважды`); continue }
      if (c.type === 'boolean') {
        if (typeof value !== 'boolean') errors.push(`${id}: нужно true или false`)
        else changes[id] = value
      } else if (c.type === 'sex') {
        const n = c.options!.indexOf(String(value))
        if (n < 0) errors.push(value === 'custom' ? `${id}: своя модель не загружена, сначала load_model` : `${id}: нужно ${c.options!.map(o => `"${o}"`).join(' или ')}`)
        else changes[id] = n
      } else if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${id}: нужно число`)
      } else {
        const next = Math.round(relative ? Number(c.value) + value : value)
        if (next < c.min! || next > c.max!) errors.push(`${id}: ${next} вне диапазона ${c.min}..${c.max}`)
        else changes[id] = next
      }
    }
  }
  if (errors.length) throw new Error('Ничего не изменено.\n' + errors.join('\n'))
  return changes
}

function suggest(controls: Control[], name: string) {
  const region = name.split('_')[0]
  const near = controls.filter(c => c.region === region).map(c => c.id)
  return near.length ? `. Есть: ${near.join(', ')}` : '. Список: list_controls'
}

/** Compact listing: left and right share a line. */
export function describe(controls: Control[]) {
  const lines: string[] = []
  let region = ''
  for (const c of controls) {
    if (c.side === 'R') continue
    if (c.region !== region) {
      region = c.region
      lines.push(`\n[${groupOf(c.group)}] ${region}${c.regionTitle ? ` — ${c.regionTitle}` : ''}`)
    }
    const range = c.type === 'number' ? `${c.min}..${c.max}${c.unit!.trim()}` : c.type === 'sex' ? c.options!.join('|') : 'true|false'
    const base = c.default === 0 || c.type !== 'number' ? '' : `, по умолчанию ${c.default}`
    if (c.side === 'L') {
      const right = controls.find(o => o.region === c.region && o.side === 'R' && o.key === c.key)
      lines.push(`${c.region}_{L|R|both}_${c.key}: ${c.label}, ${range}${base}; L=${c.value}${right ? ` R=${right.value}` : ''}`)
    } else lines.push(`${c.id}: ${c.label}, ${range}${base}; =${show(c)}`)
  }
  return lines.join('\n').trim()
}

export const changed = (controls: Control[]) =>
  Object.fromEntries(controls.filter(c => c.value !== c.default).map(c => [c.id, show(c)]))
