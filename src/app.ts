import { chromium, type Browser, type Page } from 'playwright'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installModel } from './model-files.ts'

const HTML = fileURLToPath(new URL('../app/Poseform.html', import.meta.url))
const SCRIPTS = ['./models.js', './views.js', './pose.js', './bridge.js', './compare.js', './face.js', './contact.js', './anatomy-face.js', './anatomy.js'].map(p => fileURLToPath(new URL(p, import.meta.url)))
/** Replaces the male model that is drawn into Poseform.html. */
const MALE = fileURLToPath(new URL('../models/MortimerGoth', import.meta.url))

/** Owns the browser: opens it on first use and reopens it if the user closed the window. */
export class PoseformApp {
  #browser?: Browser
  #page?: Page
  #queue: Promise<unknown> = Promise.resolve()
  #notice = ''
  #headless: boolean

  constructor(headless: boolean) {
    const noDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    if (noDisplay && !headless) console.error('poseform: нет графического дисплея, работаю в фоновом режиме')
    this.#headless = headless || noDisplay
  }

  /** Tool calls may arrive in parallel; the page has one state, so run them in order. */
  run<T>(job: (page: Page) => Promise<T>): Promise<T> {
    const result = this.#queue.then(async () => job(await this.#ready()))
    this.#queue = result.catch(() => {})
    return result
  }

  get opened() { return !!this.#page && !this.#page.isClosed() && !!this.#browser?.isConnected() }

  /** A one-off message for the agent, e.g. that the page was reopened and the pose is lost. */
  takeNotice() {
    const text = this.#notice
    this.#notice = ''
    return text
  }

  async #ready(): Promise<Page> {
    if (this.#page && !this.#page.isClosed() && this.#browser?.isConnected()) {
      if (await this.#page.evaluate(() => '__poseform' in window)) return this.#page
      this.#notice = 'Страница была перезагружена: поза и история начаты заново, своя модель выгружена.'
      await this.#inject(this.#page)
      return this.#page
    }
    this.#notice = this.#browser ? 'Окно приложения было закрыто и открыто заново: поза и история начаты заново, своя модель выгружена.'
      : 'Студия только что открыта: поза из примера, история пуста. Если до этого была другая поза, сервер перезапускался; загрузите её через load_state или load_reference.'
    await this.close()
    this.#browser = await chromium.launch({
      headless: this.#headless,
      // Without a GPU Chromium needs this flag to provide WebGL in software.
      // Poseform.html is opened as file://; without the second flag Chromium blocks files in app/css, app/js and app/static.
      args: ['--enable-unsafe-swiftshader', '--allow-file-access-from-files', ...(this.#headless ? [] : ['--window-size=1440,950'])],
    })
    const page = await this.#browser.newPage({ viewport: this.#headless ? { width: 1400, height: 900 } : null })
    page.on('pageerror', e => console.error('poseform page:', e.message))
    await page.goto(pathToFileURL(HTML).href)
    await this.#inject(page)
    return this.#page = page
  }

  async #inject(page: Page) {
    await page.waitForFunction(() => {
      const el = document.getElementById('load')!
      return el.hidden || el.textContent!.startsWith('Ошибка')
    }, null, { timeout: 60_000 })
    if (!await page.evaluate(() => document.getElementById('load')!.hidden)) throw new Error('Poseform не смог загрузить 3D-модель')
    for (const path of SCRIPTS) await page.addScriptTag({ path })
    try { await installModel(page, MALE, {}, 'male') } catch (e) {
      const message = `Мужская модель из ${MALE} не загрузилась, вместо неё прежняя: ${(e as Error).message}`
      console.error('poseform:', message)
      this.#notice = [this.#notice, message].filter(Boolean).join('\n')
    }
  }

  async close() {
    const browser = this.#browser
    this.#browser = this.#page = undefined
    await browser?.close().catch(() => {})
  }
}
