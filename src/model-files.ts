import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve as absolute } from 'node:path'
import type { Page } from 'playwright'

declare global { interface Window { __poseform: any; __models: any } }

export const MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif' }

/** Reads a .dae (or the folder with one) and its textures, and puts it in the page as the custom or the male model. */
export async function installModel(page: Page, path: string, textures: Record<string, string | undefined> = {}, slot: 'custom' | 'male' = 'custom') {
  let file = absolute(path)
  if ((await stat(file)).isDirectory()) {
    const found = (await readdir(file)).filter(f => extname(f).toLowerCase() === '.dae')
    if (found.length !== 1) throw new Error(found.length ? `В папке несколько моделей, укажите одну: ${found.join(', ')}` : `В папке нет файла .dae: ${file}`)
    file = join(file, found[0])
  }
  if (extname(file).toLowerCase() !== '.dae') throw new Error('Нужен файл .dae')
  const dae = await readFile(file, 'utf8'), folder = dirname(file)
  const nearby: Record<string, string> = await page.evaluate(([d, n, f]) => window.__models.match(d, n, f), [dae, basename(file), await readdir(folder)] as const)
  const paths = { ...Object.fromEntries(Object.entries(nearby).map(([role, name]) => [role, join(folder, name)])),
    ...Object.fromEntries(Object.entries(textures).filter(([, p]) => p).map(([role, p]) => [role, absolute(p!)])) }
  const images = Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([role, p]) => {
    const mime = MIME[extname(p).toLowerCase()]
    if (!mime) throw new Error(`Текстура ${basename(p)}: нужен PNG, JPG или WebP`)
    return [role, { name: basename(p), mime, data: (await readFile(p)).toString('base64') }]
  })))
  const installed = await page.evaluate(([d, n, i, s]) => window.__models.install(d, n, i, s), [dae, basename(file), images, slot] as const)
  return { ...installed, file, textureFiles: paths as Record<string, string> }
}
