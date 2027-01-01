// One Chromium for all studios. Each studio is a page of its own, so a pose, a history and a model
// never leak into another, while the browser itself is paid for once.
import { chromium, type Browser, type Page } from 'playwright'

/** A studio as the browser sees it. */
export interface Tenant {
  /** How long the page has been unused, ms; 0 when it must not be touched. */
  readonly unused: number
  /** Closes the page if it is still unused. */
  rest(): Promise<void>
}

/** A page used less than this ago is not taken away for another studio: its agent is probably just thinking. */
const SPARE = 5 * 60_000

export class SharedBrowser {
  /** How long an unused page stays open, ms; 0 — for ever. */
  readonly idle: number
  #headless: boolean
  #limit: number
  #spare: number
  #browser?: Promise<Browser>
  /** Places are taken before the page is there, so that parallel opens cannot exceed the limit. */
  #places = new Map<Tenant, Page | undefined>()

  constructor({ headless, idle = 0, limit = Infinity, spare = SPARE }: { headless: boolean; idle?: number; limit?: number; spare?: number }) {
    const noDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    if (noDisplay && !headless) console.error('poseform: нет графического дисплея, работаю в фоновом режиме')
    this.#headless = headless || noDisplay
    // A window belongs to the user: it is never closed by itself. A timer holds at most 2^31 ms.
    this.idle = this.#headless ? Math.min(idle, 2 ** 31 - 1) : 0
    this.#limit = limit
    this.#spare = spare
  }

  async open(tenant: Tenant): Promise<Page> {
    await this.#makeRoom()
    this.#places.set(tenant, undefined)
    try {
      const browser = await this.#launch()
      const page = await browser.newPage({ viewport: this.#headless ? { width: 1400, height: 900 } : null })
      this.#places.set(tenant, page)
      page.once('close', () => { void this.#leave(tenant, page) }) // also when the user closes the window
      return page
    } catch (e) {
      await this.#leave(tenant, undefined)
      throw e
    }
  }

  async close(tenant: Tenant, page: Page) {
    await page.close().catch(() => {})
    await this.#leave(tenant, page)
  }

  async #makeRoom() {
    while (this.#places.size >= this.#limit) {
      const [unused] = this.#headless ? [...this.#places.keys()].filter(t => t.unused && t.unused >= this.#spare).sort((a, b) => b.unused - a.unused) : []
      if (!unused) throw new Error(`Уже открыто студий: ${this.#places.size}, это предел, и все они заняты. Повторите позже, закройте лишнюю или поднимите POSEFORM_MAX_STUDIOS`)
      await unused.rest()
    }
  }

  async #launch(): Promise<Browser> {
    const known = this.#browser
    if (known) {
      const browser = await known.catch(() => undefined)
      if (browser?.isConnected()) return browser
      if (this.#browser === known) this.#browser = undefined
      return this.#launch()
    }
    return this.#browser = chromium.launch({
      headless: this.#headless,
      // Without a GPU Chromium needs this flag to provide WebGL in software.
      // Poseform.html is opened as file://; without the second flag Chromium blocks files in app/css, app/js and app/static.
      args: ['--enable-unsafe-swiftshader', '--allow-file-access-from-files', ...(this.#headless ? [] : ['--window-size=1440,950'])],
    })
  }

  /** The last one out closes the browser. */
  async #leave(tenant: Tenant, page: Page | undefined) {
    if (this.#places.has(tenant) && this.#places.get(tenant) === page) this.#places.delete(tenant)
    await page?.context().close().catch(() => {})
    if (this.#places.size) return
    const browser = this.#browser
    this.#browser = undefined
    await browser?.then(b => b.close()).catch(() => {})
  }
}
