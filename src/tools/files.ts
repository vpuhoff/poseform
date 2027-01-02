// Tools that pass files between the client and the studio. Only over HTTP: with stdio both see the same disk.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { fileName, LINK_LIFE, typeOf } from '../files.ts'
import { FILE_LIMIT, links, REMOTE, type Studio } from './shared.ts'

/** Largest file that download_file puts into the answer itself. */
const INLINE = 1_000_000
const MINUTES = LINK_LIFE / 60_000

/** The address the client has reached the server at. */
function baseOf(extra: { requestInfo?: { headers: Record<string, string | string[] | undefined> } }) {
  if (process.env.POSEFORM_PUBLIC_URL) return process.env.POSEFORM_PUBLIC_URL
  const header = (name: string) => [extra.requestInfo?.headers[name]].flat()[0]?.split(',')[0].trim()
  const host = header('x-forwarded-host') || header('host')
  if (!host || !/^[\w.:[\]-]+$/.test(host)) throw new Error('Не удалось узнать адрес сервера. Задайте его в POSEFORM_PUBLIC_URL')
  return `${header('x-forwarded-proto') === 'https' ? 'https' : 'http'}://${host}`
}

const sized = ({ name, size }: { name: string; size: number }) => `${name} (${size < 1e6 ? `${Math.ceil(size / 1000)} КБ` : `${(size / 1e6).toFixed(1)} МБ`})`

export function registerFiles(server: McpServer, studio: Studio) {
  const { files, text } = studio
  /** What to pass to the other tools. */
  const known = (name: string) => REMOTE ? name : files.file(name)

  server.registerTool('upload_file', {
    title: 'Отправить файл в студию',
    description: `Передаёт файл с машины клиента на сервер: модель, текстуры, фото, .blend, .package. Без content возвращает ссылку на ${MINUTES} минут и готовую команду curl: так передавайте всё, что больше нескольких килобайт. content — сразу содержимое небольшого файла. Модель и её текстуры кладите в одну папку: regina/Regina.dae, regina/Regina_diffuse.png. Потом укажите этот путь в load_model, load_reference, load_blend и других.`,
    inputSchema: {
      path: z.string().describe('Имя в студии, например photo.jpg или regina/Regina.dae'),
      content: z.string().optional().describe('Содержимое, если файл маленький'),
      encoding: z.enum(['utf8', 'base64']).default('utf8').describe('Как записан content'),
      overwrite: z.boolean().default(false),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  }, async ({ path, content, encoding, overwrite }, extra) => {
    const name = fileName(path), there = await stat(files.file(name)).catch(() => null)
    if (there?.isDirectory()) throw new Error(`${name} — папка, нужно имя файла`)
    if (there && !overwrite) throw new Error(`Файл уже есть: ${name}. Для замены передайте overwrite: true`)
    if (content !== undefined) {
      if (encoding === 'base64' && !/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(content)) throw new Error('content — не base64')
      const size = await files.put(name, Buffer.from(content, encoding), FILE_LIMIT)
      return text(`Сохранено: ${sized({ name, size })}. Путь для инструментов: ${known(name)}`)
    }
    const link = await links.make(baseOf(extra), 'PUT', studio.name, name)
    return text(`Отправьте файл командой (замените ФАЙЛ на путь у себя):\ncurl -fsS -T 'ФАЙЛ' '${link}'\nСсылка работает ${MINUTES} минут, токен ей не нужен. Предел — ${Math.round(FILE_LIMIT / 1e6)} МБ. Путь для инструментов после отправки: ${known(name)}`)
  })

  server.registerTool('download_file', {
    title: 'Забрать файл из студии',
    description: `Передаёт файл студии клиенту: .blend, .package, картинку, позу. Возвращает ссылку на ${MINUTES} минут и команду curl. Для папки, например комплекта export_mod, — ссылки на все её файлы. inline: true кладёт содержимое в сам ответ, до ${INLINE / 1e6} МБ.`,
    inputSchema: { path: z.string().describe('Имя из list_files'), inline: z.boolean().default(false) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path, inline }, extra) => {
    const name = fileName(path), size = await files.size(name)
    const found = size === undefined ? await stat(files.file(name)).then(s => s.isDirectory() ? files.list(name) : [], () => []) : [{ name, size }]
    if (!found.length) throw new Error(`В студии нет файла ${name}. Что есть, показывает list_files`)
    if (!inline) {
      const base = baseOf(extra)
      const lines = await Promise.all(found.map(async f => `${sized(f)}\ncurl -fsS --create-dirs -o '${f.name.replaceAll("'", "'\\''")}' '${await links.make(base, 'GET', studio.name, f.name)}'`))
      return text(`${lines.join('\n')}\nСсылки работают ${MINUTES} минут, токен им не нужен.`)
    }
    if (size === undefined) throw new Error('inline подходит только для одного файла')
    if (size > INLINE) throw new Error(`Файл ${sized({ name, size })} слишком большой для ответа, вызовите без inline`)
    const data = await readFile(files.file(name)), mimeType = typeOf(name), result = text(sized({ name, size }))
    if (mimeType === 'application/json') result.content.push({ type: 'text', text: data.toString('utf8') })
    else if (mimeType.startsWith('image/')) result.content.push({ type: 'image', data: data.toString('base64'), mimeType })
    else result.content.push({ type: 'resource', resource: { uri: `poseform://files/${name.split('/').map(encodeURIComponent).join('/')}`, mimeType, blob: data.toString('base64') } })
    return result
  })

  server.registerTool('list_files', {
    title: 'Файлы студии',
    description: 'Что отправлено через upload_file и, на удалённом сервере, что сохранили инструменты экспорта. Студию не открывает.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const all = await files.list()
    return text(all.length ? all.map(sized).join('\n') : 'Файлов нет. Отправить: upload_file')
  })

  server.registerTool('delete_file', {
    title: 'Удалить файл студии',
    description: 'Удаляет файл или папку из list_files. Загруженная модель и поза остаются: у студии своя копия.',
    inputSchema: { path: z.string() },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, async ({ path }) => {
    const name = fileName(path)
    if (!await stat(files.file(name)).catch(() => null)) throw new Error(`В студии нет файла ${name}`)
    await files.remove(name)
    return text(`Удалено: ${name}`)
  })
}
