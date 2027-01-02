import type { Page } from 'playwright'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SharedBrowser, Tenant } from './browser.ts'
import { installModel } from './model-files.ts'
import type { Autosave, Content } from './versions.ts'

const HTML = fileURLToPath(new URL('../app/Poseform.html', import.meta.url))
const SCRIPTS = ['./models.js', './views.js', './pose.js', './bridge.js', './compare.js', './face.js', './contact.js', './anatomy-face.js', './anatomy.js'].map(p => fileURLToPath(new URL(p, import.meta.url)))
/** Replaces the male model that is drawn into Poseform.html. */
const MALE = fileURLToPath(new URL('../models/MortimerGoth', import.meta.url))

/** Keeps the pose over a closed window and a restarted server. */
export interface Keeper {
  autosave: Autosave
  /**
   * Puts the last pose back into a page that has just opened. `text` is what to tell the agent, empty if there was no pose;
   * `whole` means that the history, the photos and the model are back too.
   */
  restore(page: Page): Promise<{ text: string; whole: boolean }>
  /** Keeps what the snapshots lack before the page is closed. */
  park(page: Page): Promise<void>
}

/** How long after a change in the window its snapshot is written, ms: one snapshot for a run of quick steps. */
const PAUSE = 500

/** How long closing waits for the page to hand over its history and photos, ms. */
const PARKING = 10_000

/** One studio: a page of the shared browser. Opens it on first use and again if the user closed the window or it was closed for idling. */
export class PoseformApp implements Tenant {
  #browser: SharedBrowser
  #page?: Page
  /** Why the page that was open is not there any more. */
  #gone: '' | 'window' | 'idle' = ''
  #jobs = 0
  #usedAt = 0
  #queue: Promise<unknown> = Promise.resolve()
  #notice = ''
  #keeper?: Keeper
  #timer?: NodeJS.Timeout
  #idle?: NodeJS.Timeout
  #title: string

  /** `title` tells the windows of several studios apart. */
  constructor(browser: SharedBrowser, keeper?: Keeper, title = '') {
    this.#browser = browser
    this.#keeper = keeper
    this.#title = title
  }

  /** Tool calls may arrive in parallel; the page has one state, so run them in order. */
  run<T>(job: (page: Page) => Promise<T>): Promise<T> {
    this.#jobs++
    clearTimeout(this.#idle)
    const result = this.#queue.then(async () => {
      const page = await this.#ready()
      // The answer of a tool means that its pose is already on disk.
      try { return await job(page) } finally { await this.#save(page) }
    }).finally(() => {
      this.#usedAt = Date.now()
      if (--this.#jobs) return
      if (this.#browser.idle) this.#idle = setTimeout(() => { void this.rest() }, this.#browser.idle).unref()
      this.#browser.freed()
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
    let restored = '', whole = false
    if (this.#keeper) {
      try { ({ text: restored, whole } = await this.#keeper.restore(page)) } catch (e) {
        console.error('poseform:', e)
        restored = `Последнюю позу восстановить не удалось: ${(e as Error).message}. Автоснимки: list_versions.`
      }
      this.#keeper.autosave.settled(await page.evaluate(() => window.__poseform.content()))
      await page.evaluate(() => window.__poseform.watch())
    }
    const failed = this.#notice
    // Closed for idling and back as it was: nothing the agent should care about.
    this.#notice = whole && this.#gone === 'idle' ? '' : `${opened}: ${restored || lost}`
    this.#tell(failed)
  }

  get opened() { return !!this.#page && !this.#page.isClosed() && !!this.#page.context().browser()?.isConnected() }

  /** The page was closed for idling and nobody has needed it since. */
  get resting() { return this.#gone === 'idle' && !this.opened }

  /** How long nobody has used the page, ms, at least 1; 0 while a tool is at work. */
  get unused() { return this.#jobs || !this.opened ? 0 : Math.max(1, Date.now() - this.#usedAt) }

  /** Frees the memory of an unused page. The next tool opens it again as it was. */
  rest(): Promise<void> {
    const result = this.#queue.then(async () => {
      if (this.#jobs || !this.opened) return // someone came while this was waiting
      await this.close()
      this.#gone = 'idle'
    })
    this.#queue = result.catch(() => {})
    return result
  }

  /** A one-off message for the agent, e.g. that the page was reopened and the pose is lost. */
  takeNotice() {
    const text = this.#notice
    this.#notice = ''
    return text
  }

  async #ready(): Promise<Page> {
    if (this.#page && this.opened) {
      if (await this.#page.evaluate(() => '__poseform' in window)) return this.#page
      await this.#save()
      this.#notice = ''
      await this.#inject(this.#page)
      await this.#resume(this.#page, 'Страница была перезагружена', 'поза и история начаты заново, своя модель выгружена.')
      return this.#page
    }
    const gone = this.#gone
    await this.close()
    this.#gone = gone // for the notice, and for the next try if this one fails
    this.#notice = ''
    const page = await this.#browser.open(this)
    try {
      page.on('pageerror', e => console.error('poseform page:', e.message))
      if (this.#keeper) await page.exposeFunction('__poseformChanged', this.#changed)
      await page.goto(pathToFileURL(HTML).href)
      await this.#inject(page)
      const anew = 'поза и история начаты заново, своя модель выгружена.'
      await (gone === 'window' ? this.#resume(page, 'Окно приложения было закрыто и открыто заново', anew)
        : gone === 'idle' ? this.#resume(page, 'Студия была закрыта после простоя и открыта заново', anew)
        : this.#resume(page, 'Студия только что открыта', 'поза из примера, история пуста. Если до этого была другая поза, сервер перезапускался; загрузите её через load_version, load_state или load_reference.'))
    } catch (e) {
      await this.#browser.close(this, page)
      throw e
    }
    this.#gone = 'window'
    return this.#page = page
  }

  async #inject(page: Page) {
    await page.waitForFunction(() => {
      const el = document.getElementById('load')!
      return el.hidden || el.textContent!.startsWith('Ошибка')
    }, null, { timeout: 60_000 })
    if (!await page.evaluate(() => document.getElementById('load')!.hidden)) throw new Error('Poseform не смог загрузить 3D-модель')
    for (const path of SCRIPTS) await page.addScriptTag({ path })
    if (this.#title) await page.evaluate(t => { document.title = `${t} — ${document.title}` }, this.#title)
    try { await installModel(page, MALE, {}, 'male') } catch (e) {
      const message = `Мужская модель из ${MALE} не загрузилась, вместо неё прежняя: ${(e as Error).message}`
      console.error('poseform:', message)
      this.#tell(message)
    }
  }

  async close() {
    clearTimeout(this.#idle)
    await this.#save()
    const page = this.#page, alive = this.opened
    this.#page = undefined
    this.#gone = ''
    if (page && alive && this.#keeper) await Promise.race([
      this.#keeper.park(page).catch(e => console.error('poseform: сеанс не сохранён:', (e as Error).message)),
      new Promise(r => setTimeout(r, PARKING).unref()), // a page busy with a long job must not hold the shutdown
    ])
    if (page) await this.#browser.close(this, page)
  }
}
