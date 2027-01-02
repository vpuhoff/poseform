#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, listenHttp } from './http.ts'
import { registerPose } from './tools/pose.ts'
import { registerInspect } from './tools/inspect.ts'
import { registerImport } from './tools/import.ts'
import { registerReference } from './tools/reference.ts'
import { registerExport } from './tools/export.ts'
import { registerVersions } from './tools/versions.ts'
import { registerFiles } from './tools/files.ts'
import { closeStudios, FILE_LIMIT, links, REMOTE, studio, studioName } from './tools/shared.ts'

const INSTRUCTIONS = `Управление Poseform — 3D-студией поз. Как правильно пользоваться сервером, читайте инструментом docs: без аргументов он отдаёт GUIDE.md. Порядок работы: docs → status → list_controls → set_controls → render → правки.
Куда сдвинется кисть или стопа от регулятора, показывает get_pose с effects; итоговые углы костей — get_pose. Касается ли стопа пола — check_contact, без рендера. Сломанные и перекрученные суставы и искажения лица ищет check_pose. Все эти проверки вместе с пересечениями за один вызов — evaluate_pose. Поставить ладонь на тело — place_hand, закрыть небольшой зазор между кистью и телом — press_hand, проверить, не ушла ли она внутрь, — check_intersections, вывести наружу, почти не меняя позу, — resolve_intersections.
После load_reference вызовите check_pose и исправьте сломанные суставы: распознавание ошибается. Затем сверяйте позу с фото: compare_reference показывает, evaluate_reference считает ошибку, refine_to_reference уменьшает её для руки или ноги, refine_face_to_reference подгоняет улыбку, брови, веки и взгляд. Если поза в студии другая, похожий ракурс текущей модели ищет match_view. Свою .dae загружает load_model. Позу на риг Sims 4 в .blend пишет export_blend; обратно load_blend и сразу рендер. keep у загрузки и apply_parts берут из файла только тело, кисти, голову или лицо; после них вызовите check_intersections. Вид как в CAS — render с cas: true, поза студии не меняется. Голову в градусах ставит set_head. Позу слева направо отражает flip_pose; повторный вызов возвращает исходную. Комплект для мода — export_mod; готовый CAS .package — export_sims4; набор Pose Player — export_pose_player. Состав .package смотрит inspect_package, проверку — check_package. Для сборки .blend из .dae нужен Blender 4.x (blender_45 или BLENDER_DAE).
Студия определяется адресом: на /mcp она общая для всех клиентов, на /mcp/<имя> — отдельная. Каждое изменение позы само попадает в автоснимок, после перезапуска студия открывается с последней позой. Удачную позу сохраняйте через save_version; list_versions показывает версии и автоснимки, load_version возвращает, compare_versions сравнивает две.
Регуляторы частей тела добавляются к базовой позе (при старте это поза из примера). Чтобы лепить позу с нуля, поставьте body, hands и face в 0.
L и R — стороны самой модели, не зрителя: на виде front левая рука модели справа на картинке.
Знак углов проще проверить рендером. Позу смотрите минимум с двух ракурсов: по одному глубина не видна.`

const FILES = REMOTE
  ? `\nСервер удалённый: файлов на машине клиента он не видит. Модель, фото, .blend и .package сначала отправьте через upload_file (он даёт команду curl), затем укажите то же имя в load_model, load_reference и других. Экспорт сохраняйте под простым именем (pose.blend) и забирайте через download_file. Что лежит в студии — list_files. Сервер мог спать или обслуживать другого: первый ответ бывает дольше обычного, поза сохраняется.`
  : ''

/** `name` is the studio from the address; without it the common one. */
function createServer(name?: string) {
  const its = studio(name)
  const server = new McpServer({ name: 'poseform', version: '0.1.0' }, { instructions: INSTRUCTIONS + FILES })
  registerPose(server, its)
  registerInspect(server, its)
  registerImport(server, its)
  registerReference(server, its)
  registerExport(server, its)
  registerVersions(server, its)
  if (bind) registerFiles(server, its)
  return server
}

function flag(name: string) {
  const eq = process.argv.find(a => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = process.argv.indexOf(name)
  const next = i >= 0 ? process.argv[i + 1] : undefined
  return next && !next.startsWith('-') ? next : undefined
}

function httpListen() {
  const raw = flag('--http')
  if (raw === undefined && !process.argv.includes('--http') && process.env.POSEFORM_HTTP !== '1' && !REMOTE) return null
  const bind = raw || process.env.POSEFORM_HTTP_BIND || ''
  const portFlag = flag('--port') || process.env.POSEFORM_HTTP_PORT
  let host = DEFAULT_HTTP_HOST, port = Number(portFlag || DEFAULT_HTTP_PORT)
  if (bind.includes(':')) {
    const [h, p] = bind.split(':')
    if (h) host = h
    if (p) port = Number(p)
  } else if (bind && bind !== '1') {
    if (/^\d+$/.test(bind)) port = Number(bind)
    else host = bind
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Некорректный порт HTTP: ${portFlag || bind}`)
  if (REMOTE && !process.env.POSEFORM_MCP_TOKEN) throw new Error('POSEFORM_REMOTE=1: задайте POSEFORM_MCP_TOKEN, иначе студией сможет управлять любой, кто знает адрес')
  return { host, port, token: process.env.POSEFORM_MCP_TOKEN }
}

let closing = false
let http: Awaited<ReturnType<typeof listenHttp>> | undefined
async function shutdown() {
  if (closing) return
  closing = true
  await http?.close()
  await closeStudios()
  process.exit(0)
}
process.on('SIGINT', shutdown).on('SIGTERM', shutdown)

const bind = httpListen()
if (bind) {
  // -p agents come and go; closing stdin must not stop the studio.
  http = await listenHttp({ ...bind, createServer, studioName, stream: !REMOTE, files: { links, limit: FILE_LIMIT, store: name => studio(name).files } })
} else {
  process.stdin.on('end', shutdown).on('close', shutdown)
  await createServer().connect(new StdioServerTransport())
}
