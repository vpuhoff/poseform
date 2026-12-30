import { chromium, type Browser, type Page } from 'playwright'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installModel } from './model-files.ts'
import type { Autosave, Content } from './versions.ts'

const HTML = fileURLToPath(new URL('../app/Poseform.html', import.meta.url))
const SCRIPTS = ['./models.js', './views.js', './pose.js', './bridge.js', './compare.js', './face.js', './contact.js', './anatomy-face.js', './anatomy.js'].map(p => fileURLToPath(new URL(p, import.meta.url)))
/** Replaces the male model that is drawn into Poseform.html. */
const MALE = fileURLToPath(new URL('../models/MortimerGoth', import.meta.url))

/** Keeps the pose over a closed window and a restarted server. */
export interface Keeper {
  autosave: Autosave
  /** Puts the last pose back into a page that has just opened; returns what to tell the agent, or nothing if there was no pose. */
  restore(page: Page): Promise<string>
}

/** How long after a change in the window its snapshot is written, ms: one snapshot for a run of quick steps. */
const PAUSE = 500

/** Owns the browser: opens it on first use and reopens it if the user closed the window. */
export class PoseformApp {
  #browser?: Browser
  #page?: Page
  #queue: Promise<unknown> = Promise.resolve()
  #notice = ''
  #headless: boolean
  #keeper?: Keeper
  #timer?: NodeJS.Timeout

  constructor(headless: boolean, keeper?: Keeper) {
    this.#keeper = keeper
    const noDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    if (noDisplay && !headless) console.error('poseform: нет графического дисплея, работаю в фоновом режиме')
    this.#headless = headless || noDisplay
  }

  /** Tool calls may arrive in parallel; the page has one state, so run them in order. */
  run<T>(job: (page: Page) => Promise<T>): Promise<T> {
    const result = this.#queue.then(async () => {
      const page = await this.#ready()
      // The answer of a tool means that its pose is already on disk.
      try { return await job(page) } finally { await this.#save(page) }
    })
    this.#queue = result.catch(() => {})
    return result
  }

  /** Never throws: a full disk must not break the tools. */
  async #save(page?: Page) {
    if (!this.#keeper) return
    clearTimeout(this.#timer)
    // A window closed in the middle leaves what it reported before that.
    if (page) await page.evaluate(() => window.__poseform.content()).then(c => this.#keeper!.autosave.changed(c), () => {})
    this.#tell(await this.#keeper.autosave.flush())
  }

  #tell(message: string) { this.#notice = [this.#notice, message].filter(Boolean).join('\n') }

  /** The user changed something in the window. */
  #changed = (content: Content) => {
    this.#keeper!.autosave.changed(content)
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => { this.#queue = this.#queue.then(() => this.#save()) }, PAUSE)
  }

  /** Called when the page is ready, with the example pose on it. `lost` is said when there is nothing to put back. */
  async #resume(page: Page, opened: string, lost: string) {
    let restored = ''
    if (this.#keeper) {
      try { restored = await this.#keeper.restore(page) } catch (e) {
        console.error('poseform:', e)
        restored = `Последнюю позу восстановить не удалось: ${(e as Error).message}. Автоснимки: list_versions.`
      }
      this.#keeper.autosave.settled(await page.evaluate(() => window.__poseform.content()))
      await page.evaluate(() => window.__poseform.watch())
    }
    const failed = this.#notice
    this.#notice = `${opened}: ${restored || lost}`
    this.#tell(failed)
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
      await this.#save()
      this.#notice = ''
      await this.#inject(this.#page)
      await this.#resume(this.#page, 'Страница была перезагружена', 'поза и история начаты заново, своя модель выгружена.')
      return this.#page
    }
    const reopened = !!this.#browser
    await this.close()
    this.#notice = ''
    this.#browser = await chromium.launch({
      headless: this.#headless,
      // Without a GPU Chromium needs this flag to provide WebGL in software.
      // Poseform.html is opened as file://; without the second flag Chromium blocks files in app/css, app/js and app/static.
      args: ['--enable-unsafe-swiftshader', '--allow-file-access-from-files', ...(this.#headless ? [] : ['--window-size=1440,950'])],
    })
    const page = await this.#browser.newPage({ viewport: this.#headless ? { width: 1400, height: 900 } : null })
    page.on('pageerror', e => console.error('poseform page:', e.message))
    if (this.#keeper) await page.exposeFunction('__poseformChanged', this.#changed)
    await page.goto(pathToFileURL(HTML).href)
    await this.#inject(page)
    await (reopened ? this.#resume(page, 'Окно приложения было закрыто и открыто заново', 'поза и история начаты заново, своя модель выгружена.')
      : this.#resume(page, 'Студия только что открыта', 'поза из примера, история пуста. Если до этого была другая поза, сервер перезапускался; загрузите её через load_version, load_state или load_reference.'))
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
      this.#tell(message)
    }
  }

  async close() {
    await this.#save()
    const browser = this.#browser
    this.#browser = this.#page = undefined
    await browser?.close().catch(() => {})
  }
}
