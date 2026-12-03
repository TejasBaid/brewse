import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Menu, WebContentsView, clipboard, session as electronSession, type MenuItemConstructorOptions, type NavigationEntry, type Session, type WebContents } from 'electron'
import { DEFAULT_PROFILE, isPrivateProfile, isUserProfile, type CreateTabOptions, type TabInfo, type TabsState } from '../shared/protocol'
import { errorPage, isCertError, internalTarget, IGNORED_ERRORS } from './pages'
import type { Shell } from './shell'
import { resolveInput, searchUrl } from './url'

interface Tab {
  info: TabInfo
  /** null while the tab is asleep (restored but not yet loaded, or put to sleep to save memory). */
  view: WebContentsView | null
  saved?: { entries: NavigationEntry[]; index: number }
  debuggerAttached: boolean
  lastActive: number
  /** Set while the page is drawn scaled down in a task's floating window; identifies the scale in force. */
  zoom?: number
  /** The window the tab is in now. A tab can be moved to another window, so its handlers look this up each time. */
  mgr: TabManager
  /** The warning page in view, and the one-time word that proves a choice on it came from that page and not from a site. */
  interstitial?: { nonce: string; url: string; kind: 'cert' | 'unsafe' }
}

export interface ClosedTab {
  url: string
  title: string
  pinned?: boolean
  index: number
  saved?: { entries: NavigationEntry[]; index: number }
}

/** What the tab manager needs from the rest of the browser. Shared by every window. */
export interface TabHooks {
  prepareSession?: (ses: Session, profile: string) => void
  /** Safe Browsing: the threat a URL is listed for, or null. */
  checkUrl?: (url: string) => Promise<string | null>
  /** A site the user chose to visit despite a warning, for this run of the app. */
  allowed?: Set<string>
  zoomFor?: (host: string) => number | undefined
  saveZoom?: (host: string, level: number) => void
  /** The preload for web pages (password saving and filling). Not given to agent tabs. */
  pagePreload?: string
  /** Open a URL in a new window, optionally a private one. */
  openWindow?: (url: string, opts: { private?: boolean }) => void
  bookmark?: (url: string, title: string) => void
}

const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock'])

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/**
 * Owns the tabs of one window. One WebContentsView per tab; only the active one is visible.
 * Emits 'changed' whenever the tab list or any tab's state changes, 'cdp' for
 * DevTools Protocol events, and 'visit' for history.
 */
export class TabManager extends EventEmitter {
  /** Tab ids are unique across every window, so the core can name a tab without knowing where it is. */
  private static seq = 0
  private tabs = new Map<string, Tab>()
  private order: string[] = []
  private static preparedSessions = new WeakSet<Session>()
  activeId: string | null = null
  /** A small picture of each tab as it last looked, for the overview. */
  readonly thumbs = new Map<string, string>()
  /** Tabs closed in this window, newest last, so ⇧⌘T can bring them back. */
  readonly closed: ClosedTab[] = []

  constructor(
    readonly shell: Shell,
    private hooks: TabHooks = {},
    /** The profile new user tabs in this window use: the default one, another of the user's, or a private one. */
    readonly profile: string = DEFAULT_PROFILE,
  ) {
    super()
  }

  get isPrivate(): boolean {
    return isPrivateProfile(this.profile)
  }

  // ---- queries ---------------------------------------------------------------

  state(): TabsState {
    return { tabs: this.order.map((id) => this.tabs.get(id)!.info), activeId: this.activeId }
  }

  get(id: string): Tab | undefined {
    return this.tabs.get(id)
  }

  has(id: string): boolean {
    return this.tabs.has(id)
  }

  info(id: string): TabInfo | undefined {
    return this.tabs.get(id)?.info
  }

  active(): Tab | undefined {
    return this.activeId ? this.tabs.get(this.activeId) : undefined
  }

  webContents(id: string): WebContents {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error(`no tab ${id}`)
    return this.wake(tab).webContents
  }

  /** The tab a page's webContents belongs to. */
  byWebContents(wc: WebContents): Tab | undefined {
    for (const tab of this.tabs.values()) if (tab.view?.webContents === wc) return tab
    return undefined
  }

  // ---- lifecycle -------------------------------------------------------------

  create(opts: CreateTabOptions = {}): TabInfo {
    const id = `t${++TabManager.seq}`
    const owner = opts.owner ?? 'user'
    const profile = opts.profile ?? (owner === 'user' ? this.profile : DEFAULT_PROFILE)
    const url = opts.url ? resolveInput(opts.url) : 'about:blank'
    const tab: Tab = {
      info: { id, title: 'New Tab', url, loading: false, canGoBack: false, canGoForward: false, owner, profile, session: opts.session, private: isPrivateProfile(profile) || undefined },
      view: null,
      debuggerAttached: false,
      lastActive: Date.now(),
      mgr: this,
    }
    this.tabs.set(id, tab)
    const openerIndex = opts.opener ? this.order.indexOf(opts.opener) : -1
    if (openerIndex >= 0) this.order.splice(openerIndex + 1, 0, id)
    else this.order.push(id)
    this.keepPinnedFirst()

    this.wake(tab)
    if (opts.activate ?? owner === 'user') this.activate(id)
    else if (!this.activeId) {
      this.activeId = id
      this.relayout()
    }
    this.changed()
    return tab.info
  }

  /** Restore a tab without loading it; it loads the first time it is activated. */
  createAsleep(url: string, title: string, opts: { pinned?: boolean; saved?: { entries: NavigationEntry[]; index: number } } = {}): TabInfo {
    const id = `t${++TabManager.seq}`
    const tab: Tab = {
      info: { id, title: title || url, url, loading: false, canGoBack: (opts.saved?.index ?? 0) > 0, canGoForward: false, owner: 'user', profile: this.profile, asleep: true, pinned: opts.pinned || undefined, private: this.isPrivate || undefined },
      view: null,
      saved: opts.saved?.entries.length ? opts.saved : undefined,
      debuggerAttached: false,
      lastActive: 0,
      mgr: this,
    }
    this.tabs.set(id, tab)
    this.order.push(id)
    this.keepPinnedFirst()
    this.changed()
    return tab.info
  }

  close(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    const index = this.order.indexOf(id)
    // Your own pages can be brought back with ⇧⌘T; an agent's are its business.
    if (tab.info.owner === 'user' && !this.isBlank(id)) {
      this.closed.push({ url: tab.info.url, title: tab.info.title, pinned: tab.info.pinned, index, saved: this.history(tab) })
      if (this.closed.length > 25) this.closed.shift()
    }
    this.order.splice(index, 1)
    this.tabs.delete(id)
    this.thumbs.delete(id)
    this.destroyView(tab)
    if (this.activeId === id) {
      this.activeId = null
      // Prefer a neighbouring tab of your own. Outside the page view (a task, the overview) the view stays where it is.
      const mine = (t: string | undefined) => t && this.tabs.get(t)?.info.owner === 'user'
      const next = [this.order[index], this.order[index - 1], ...this.order].find(mine) ?? this.order[index] ?? this.order[index - 1]
      if (next) {
        if (this.shell.layout.mode === 'browse') this.activate(next)
        else this.activeId = next
      }
    }
    this.emit('closed', id)
    this.changed()
  }

  /** Bring back the tab closed most recently, with its history. */
  reopen(): TabInfo | undefined {
    const last = this.closed.pop()
    if (!last) return undefined
    const info = this.createAsleep(last.url, last.title, { pinned: last.pinned, saved: last.saved })
    this.move(info.id, Math.min(last.index, this.order.length - 1))
    this.activate(info.id)
    return info
  }

  /** The user chose a tab: show that page, leaving any task view. */
  activate(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab) return
    this.activeId = id
    tab.lastActive = Date.now()
    if (this.shell.layout.mode !== 'browse') this.shell.setLayout({ mode: 'browse', peek: null })
    else this.relayout()
    // A tab with nothing in it yet shows the start page, which the window draws; the keyboard goes there.
    if (!this.shell.overlayOpen) (this.isBlank(id) ? this.shell.ui : tab.view)?.webContents.focus()
    this.changed()
  }

  /** A tab that has not been taken anywhere yet. */
  isBlank(id: string | null): boolean {
    const url = id ? this.tabs.get(id)?.info.url : undefined
    return !!id && this.tabs.has(id) && (!url || url === 'about:blank')
  }

  /** Put a tab somewhere else in the row. Pinned tabs stay ahead of the rest. */
  move(id: string, to: number): void {
    const from = this.order.indexOf(id)
    if (from < 0) return
    this.order.splice(from, 1)
    this.order.splice(Math.max(0, Math.min(to, this.order.length)), 0, id)
    this.keepPinnedFirst()
    this.changed()
  }

  setPinned(id: string, pinned: boolean): void {
    const tab = this.tabs.get(id)
    if (!tab || tab.info.owner !== 'user') return
    tab.info.pinned = pinned || undefined
    // A tab that is pinned goes to the end of the pinned ones; one unpinned goes just after them.
    this.order.splice(this.order.indexOf(id), 1)
    const firstUnpinned = this.order.findIndex((t) => !this.tabs.get(t)?.info.pinned)
    this.order.splice(firstUnpinned < 0 ? this.order.length : firstUnpinned, 0, id)
    this.changed()
  }

  private keepPinnedFirst(): void {
    const pinned = this.order.filter((t) => this.tabs.get(t)?.info.pinned)
    if (!pinned.length) return
    this.order = [...pinned, ...this.order.filter((t) => !this.tabs.get(t)?.info.pinned)]
  }

  /**
   * A page a task was working in becomes the user's: it joins their tabs, is kept
   * when the task is put away, and is throttled in the background like any other.
   */
  adopt(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab || tab.info.owner === 'user') return
    tab.info.owner = 'user'
    tab.info.session = undefined
    tab.info.busy = false
    tab.view?.webContents.setBackgroundThrottling(true)
    this.emit('adopted', id)
    this.changed()
  }

  /** Hand a tab, page and all, to another window. */
  release(id: string): Tab | undefined {
    const tab = this.tabs.get(id)
    if (!tab) return undefined
    this.order.splice(this.order.indexOf(id), 1)
    this.tabs.delete(id)
    this.thumbs.delete(id)
    if (tab.view) {
      this.scale(tab, 1, null)
      tab.view.setVisible(false)
      this.shell.removeTabView(tab.view)
    }
    if (this.activeId === id) {
      this.activeId = null
      const next = this.order.find((t) => this.tabs.get(t)?.info.owner === 'user') ?? this.order[0]
      if (next) this.activate(next)
    }
    this.changed()
    return tab
  }

  accept(tab: Tab, opts: { activate?: boolean } = {}): void {
    tab.mgr = this
    this.tabs.set(tab.info.id, tab)
    this.order.push(tab.info.id)
    this.keepPinnedFirst()
    if (tab.view) {
      tab.view.setBorderRadius(this.shell.cardRadius)
      this.shell.addTabView(tab.view)
    }
    if (opts.activate) this.activate(tab.info.id)
    else this.relayout()
    this.changed()
  }

  /** Free a tab's renderer, keeping its history so it can be restored on demand. */
  sleep(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab || !tab.view || id === this.activeId || this.shell.layout.peeks.includes(id) || tab.info.busy) return
    tab.saved = this.history(tab)
    this.destroyView(tab)
    tab.info.asleep = true
    tab.info.loading = false
    tab.info.audible = undefined
    this.changed()
  }

  /** Put user tabs that have been in the background for a while to sleep. */
  sleepIdle(olderThanMs: number): void {
    const cutoff = Date.now() - olderThanMs
    for (const tab of this.tabs.values()) {
      if (tab.view && tab.info.owner === 'user' && !tab.info.pinned && tab.info.id !== this.activeId && tab.lastActive < cutoff) {
        if (!tab.view.webContents.isCurrentlyAudible()) this.sleep(tab.info.id)
      }
    }
  }

  /** A tab's back-and-forward list, for saving or for bringing it back after it is closed. */
  history(tab: Tab): { entries: NavigationEntry[]; index: number } | undefined {
    if (!tab.view || tab.view.webContents.isDestroyed()) return tab.saved
    const nav = tab.view.webContents.navigationHistory
    // Warning and error pages are not worth going back to.
    const entries = nav.getAllEntries().map((e) => ({ url: internalTarget(e.url) ?? e.url, title: e.title }))
    return { entries, index: nav.getActiveIndex() }
  }

  /**
   * Put the right tab on screen. In a page view that is the user's active tab,
   * filling the card. In a task view it is the tab that task is working on,
   * shown small and at half scale in the floating window.
   */
  relayout(): void {
    const mode = this.shell.layout.mode
    const task = mode === 'chat'
    // Pages give way entirely to the overview, the task list, the library and settings.
    const showId = task ? this.shell.layout.peek : mode === 'browse' ? this.activeId : null
    // A task view shows every page the task is working in, live: one large, the rest small.
    const tiles = task ? this.shell.tiles().filter((t) => this.tabs.has(t.id)) : []
    const live = new Set(tiles.map((t) => t.id))
    for (const tab of this.tabs.values()) {
      if (!tab.view || tab.info.id === showId || live.has(tab.info.id)) continue
      if (tab.view.getVisible()) tab.view.setVisible(false)
      this.scale(tab, 1, null)
    }
    if (task) {
      for (const tile of tiles) {
        const tab = this.tabs.get(tile.id)!
        const view = this.wake(tab)
        const bounds = this.shell.tileView(tile)
        view.setBounds(bounds)
        // Each is the real page at laptop width, scaled to fit, so its layout never changes.
        this.scale(tab, bounds.width / this.shell.pageWidth(), bounds)
        view.setVisible(true)
      }
      this.shell.raiseOverlay()
      return
    }
    const tab = showId ? this.tabs.get(showId) : undefined
    if (!tab) return
    const view = this.wake(tab)
    // An empty tab has no page to show; the window draws its start page in the card instead.
    if (this.isBlank(tab.info.id)) {
      if (view.getVisible()) view.setVisible(false)
      return
    }
    const bounds = this.shell.cardBounds()
    view.setBounds(bounds)
    this.scale(tab, 1, bounds)
    view.setVisible(true)
    this.shell.raiseOverlay()
  }

  /**
   * Draw a tab's page smaller than life without changing its layout: the page
   * keeps a laptop-sized viewport and only the picture of it is scaled. This is
   * done per tab through the DevTools Protocol, because Chromium's own zoom is
   * shared by every tab on the same site.
   */
  private scale(tab: Tab, factor: number, bounds: Electron.Rectangle | null): void {
    if (!tab.view) return
    const wc = tab.view.webContents
    if (factor >= 0.999 || !bounds) {
      if (tab.zoom === undefined) return
      tab.zoom = undefined
      if (wc.debugger.isAttached()) void wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {})
      return
    }
    const key = Math.round(factor * 1000) + bounds.width * 7 + bounds.height * 13
    if (tab.zoom === key) return
    tab.zoom = key
    try {
      if (!wc.debugger.isAttached()) this.attachDebugger(tab.info.id)
      void wc.debugger
        .sendCommand('Emulation.setDeviceMetricsOverride', {
          width: Math.round(bounds.width / factor),
          height: Math.round(bounds.height / factor),
          deviceScaleFactor: 0,
          mobile: false,
          scale: factor,
        })
        .catch(() => {})
    } catch {
      // Another debugger (the page's own DevTools) holds the tab; it is shown unscaled.
    }
  }

  // ---- navigation ------------------------------------------------------------

  navigate(id: string, input: string): void {
    const wc = this.webContents(id)
    const tab = this.tabs.get(id)!
    const url = resolveInput(input)
    if (this.isBlank(id) && url !== 'about:blank') {
      // Leaving the start page: the page takes the card at once, while it loads.
      tab.info.url = url
      this.relayout()
      if (id === this.activeId && !this.shell.overlayOpen) wc.focus()
      this.changed()
    }
    void wc.loadURL(url).catch(() => {})
  }

  back(id: string): void {
    const nav = this.webContents(id).navigationHistory
    if (nav.canGoBack()) nav.goBack()
  }

  forward(id: string): void {
    const nav = this.webContents(id).navigationHistory
    if (nav.canGoForward()) nav.goForward()
  }

  reload(id: string, hard = false): void {
    const tab = this.tabs.get(id)
    // Reloading a warning or a crashed page means trying the page itself again.
    const target = tab?.view ? internalTarget(tab.view.webContents.getURL()) : null
    if (target) return void this.webContents(id).loadURL(target).catch(() => {})
    if (hard) this.webContents(id).reloadIgnoringCache()
    else this.webContents(id).reload()
  }

  stop(id: string): void {
    this.webContents(id).stop()
  }

  setBusy(id: string, busy: boolean): void {
    const tab = this.tabs.get(id)
    if (!tab || tab.info.busy === busy) return
    tab.info.busy = busy
    this.changed()
  }

  setMuted(id: string, muted: boolean): void {
    const tab = this.tabs.get(id)
    if (!tab?.view) return
    tab.view.webContents.setAudioMuted(muted)
    tab.info.muted = muted || undefined
    this.changed()
  }

  /** Zoom the page in view by a step, back to actual size with 0. Remembered per site. */
  zoom(id: string, step: number): void {
    const tab = this.tabs.get(id)
    const wc = tab?.view?.webContents
    if (!tab || !wc) return
    const level = step === 0 ? 0 : Math.max(-7.6, Math.min(9, wc.getZoomLevel() + step))
    wc.setZoomLevel(level)
    const host = hostOf(wc.getURL())
    if (host && !tab.info.private) this.hooks.saveZoom?.(host, level)
    this.showZoom(tab, level)
  }

  private showZoom(tab: Tab, level: number): void {
    const percent = Math.round(Math.pow(1.2, level) * 100)
    const next = percent === 100 ? undefined : percent
    if (tab.info.zoom === next) return
    tab.info.zoom = next
    this.changed()
  }

  // ---- find in page ------------------------------------------------------------

  find(id: string, text: string, opts: { forward?: boolean; findNext?: boolean } = {}): void {
    const wc = this.tabs.get(id)?.view?.webContents
    if (!wc) return
    if (!text) {
      wc.stopFindInPage('clearSelection')
      this.emit('found', { id, matches: 0, active: 0 })
      return
    }
    wc.findInPage(text, { forward: opts.forward ?? true, findNext: opts.findNext ?? false, matchCase: false })
  }

  stopFind(id: string): void {
    this.tabs.get(id)?.view?.webContents.stopFindInPage('keepSelection')
  }

  /** Keep a small picture of a tab, taken while it is on screen at full size. */
  async snapshot(id: string | null): Promise<void> {
    const tab = id ? this.tabs.get(id) : undefined
    if (!tab?.view || !tab.view.getVisible() || tab.zoom !== undefined || tab.info.private) return
    try {
      const image = await tab.view.webContents.capturePage()
      if (image.isEmpty()) return
      const jpeg = image.resize({ width: 640, quality: 'good' }).toJPEG(72)
      this.thumbs.set(tab.info.id, `data:image/jpeg;base64,${jpeg.toString('base64')}`)
      // A picture of each of your own pages is also kept by address, for the new tab page.
      if (tab.info.owner === 'user' && tab.info.profile === DEFAULT_PROFILE && /^https?:/.test(tab.info.url) && !this.shell.layout.frame) this.emit('thumb', { url: tab.info.url, jpeg })
    } catch {}
  }

  // ---- DevTools Protocol -------------------------------------------------------

  attachDebugger(id: string): void {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error(`no tab ${id}`)
    const wc = this.wake(tab).webContents
    if (tab.debuggerAttached && wc.debugger.isAttached()) return
    wc.debugger.attach('1.3')
    tab.debuggerAttached = true
  }

  async cdp(id: string, method: string, params?: object, sessionId?: string): Promise<unknown> {
    const tab = this.tabs.get(id)
    if (!tab) throw new Error(`no tab ${id}`)
    const wc = this.wake(tab).webContents
    if (!wc.debugger.isAttached()) this.attachDebugger(id)
    return wc.debugger.sendCommand(method, params, sessionId)
  }

  // ---- warnings ----------------------------------------------------------------

  /** A choice made on a warning page: go on to the site anyway, or go back. Only honoured with the page's own word. */
  private interstitialAction(tab: Tab, message: string): void {
    const m = /^brewse:action:(proceed|back):([0-9a-f]{32})$/.exec(message)
    const shown = tab.interstitial
    if (!m || !shown || m[2] !== shown.nonce || !tab.view) return
    const wc = tab.view.webContents
    tab.interstitial = undefined
    if (m[1] === 'proceed') {
      this.hooks.allowed?.add(`${shown.kind}:${hostOf(shown.url)}`)
      void wc.loadURL(shown.url).catch(() => {})
    } else if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
    else void wc.loadURL('about:blank').catch(() => {})
  }

  private async showInterstitial(tab: Tab, kind: 'cert' | 'unsafe', url: string, detail: string): Promise<void> {
    const wc = tab.view?.webContents
    if (!wc || wc.isDestroyed()) return
    const nonce = randomBytes(16).toString('hex')
    tab.interstitial = { nonce, url, kind }
    if (kind === 'unsafe') {
      wc.stop()
      void wc.loadURL(`brewse://warning/unsafe?u=${encodeURIComponent(url)}&t=${encodeURIComponent(detail)}&nonce=${nonce}`).catch(() => {})
      return
    }
    // A certificate failure leaves Chromium's own error document in place, under the failed address;
    // the warning is written into it, so back, forward and reload behave as they would for the site.
    await this.inject(wc, errorPage({ kind: 'cert', url, detail, nonce }))
  }

  private async inject(wc: WebContents, page: { html: string; script: string }): Promise<void> {
    if (wc.isDestroyed()) return
    await wc.executeJavaScript(`document.documentElement.innerHTML = ${JSON.stringify(page.html)}; ${page.script}`, false).catch(() => {})
  }

  // ---- internals -------------------------------------------------------------

  private sessionFor(profile: string): Session {
    // The user's profiles persist; agent and private profiles have no `persist:` prefix, so they live in memory only.
    const partition = profile === DEFAULT_PROFILE ? 'persist:brewse-default' : isUserProfile(profile) ? `persist:brewse-${profile}` : isPrivateProfile(profile) ? `brewse-${profile}` : `brewse-agent-${profile}`
    const ses = electronSession.fromPartition(partition)
    if (!TabManager.preparedSessions.has(ses)) {
      TabManager.preparedSessions.add(ses)
      // Present as the Chromium we are; the Electron/app tokens only cause sites to misdetect us.
      ses.setUserAgent(ses.getUserAgent().replace(/ Electron\/\S+/, '').replace(/ brewse\/\S+/i, ''))
      const isAgent = !isUserProfile(profile) && !isPrivateProfile(profile)
      if (isAgent) {
        ses.setPermissionRequestHandler((_wc, permission, callback) => callback(false))
        ses.setPermissionCheckHandler(() => false)
      } else {
        // Ordinary permissions are allowed; the rest are asked of the user (see permissions.ts), which replaces these.
        ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
        ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))
      }
      this.hooks.prepareSession?.(ses, profile)
    }
    return ses
  }

  private wake(tab: Tab): WebContentsView {
    if (tab.view) return tab.view
    const { info } = tab
    const view = new WebContentsView({
      webPreferences: {
        session: this.sessionFor(info.profile),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // Agent tabs must keep running at full speed while in the background.
        backgroundThrottling: info.owner !== 'agent',
        // Chromium's PDF viewer.
        plugins: true,
        spellcheck: true,
        preload: info.owner === 'user' ? this.hooks.pagePreload : undefined,
      },
    })
    tab.view = view
    tab.debuggerAttached = false
    info.asleep = false
    view.setBorderRadius(this.shell.cardRadius)
    view.setBackgroundColor('#ffffff')
    view.setVisible(false)
    view.setBounds(this.shell.cardBounds())
    this.shell.addTabView(view)
    this.wire(tab, view.webContents)

    if (tab.saved && tab.saved.entries.length) {
      void view.webContents.navigationHistory.restore(tab.saved).catch(() => view.webContents.loadURL(info.url).catch(() => {}))
      tab.saved = undefined
    } else {
      // Always load something, even a blank page: without a document the tab has no
      // renderer, and DevTools Protocol commands sent to it would wait forever.
      void view.webContents.loadURL(info.url || 'about:blank').catch(() => {})
    }
    return view
  }

  private destroyView(tab: Tab): void {
    const view = tab.view
    if (!view) return
    tab.view = null
    tab.debuggerAttached = false
    tab.zoom = undefined
    tab.mgr.shell.removeTabView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close()
  }

  private wire(tab: Tab, wc: WebContents): void {
    const { info } = tab
    // The tab may have moved to another window since; always reach the one it is in now.
    const m = () => tab.mgr
    const sync = () => {
      if (wc.isDestroyed()) return
      const wasBlank = m().isBlank(info.id)
      const raw = wc.getURL() || info.url
      // A warning page stands for the page it is about: the address shown is that page's.
      info.url = internalTarget(raw) ?? raw
      if (wasBlank !== m().isBlank(info.id) && info.id === m().activeId) m().relayout()
      info.title = m().isBlank(info.id) ? 'New tab' : raw.startsWith('brewse://') ? hostOf(info.url) || info.url : wc.getTitle() || info.url
      info.loading = wc.isLoading()
      info.canGoBack = wc.navigationHistory.canGoBack()
      info.canGoForward = wc.navigationHistory.canGoForward()
      m().changed()
    }
    const remembers = () => info.owner === 'user' && isUserProfile(info.profile)
    wc.on('did-start-loading', sync)
    wc.on('did-stop-loading', sync)
    wc.on('did-stop-loading', () => setTimeout(() => void m().snapshot(info.id), 900))
    wc.on('page-title-updated', sync)
    wc.on('did-navigate-in-page', sync)
    wc.on('did-navigate', (_e, url) => {
      info.favicon = undefined
      sync()
      if (url.startsWith('brewse://')) return
      if (remembers()) m().emit('visit', { url, title: wc.getTitle() })
      // Each site keeps the zoom it was last given.
      const host = hostOf(url)
      const level = host && !info.private ? this.hooks.zoomFor?.(host) : undefined
      if (level !== undefined && Math.abs(wc.getZoomLevel() - level) > 0.01) wc.setZoomLevel(level)
      m().showZoom(tab, level ?? wc.getZoomLevel())
    })
    wc.on('page-title-updated', (_e, title) => {
      if (remembers()) m().emit('title', { url: wc.getURL(), title })
    })
    wc.on('page-favicon-updated', (_e, favicons) => {
      info.favicon = favicons[0]
      if (remembers() && info.favicon) m().emit('favicon', { url: wc.getURL(), favicon: info.favicon })
      m().changed()
    })
    wc.on('audio-state-changed', (e) => {
      info.audible = e.audible || undefined
      m().changed()
    })
    wc.on('found-in-page', (_e, r) => m().emit('found', { id: info.id, matches: r.matches, active: r.activeMatchOrdinal }))

    // ---- safety ----
    // Before a page commits, check it against Safe Browsing. The check is local and quick unless the address is
    // on a list, so a page that is listed is caught before it has done much.
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument || !/^https?:/.test(details.url)) return
      const check = this.hooks.checkUrl
      if (!check || this.hooks.allowed?.has(`unsafe:${hostOf(details.url)}`)) return
      void check(details.url).then((threat) => threat && void m().showInterstitial(tab, 'unsafe', details.url, threat))
    })
    wc.on('will-navigate', (e) => {
      // Sites may never reach Brewse's own pages.
      if (e.url.startsWith('brewse:')) e.preventDefault()
    })
    // A warning page's buttons, checked against the warning's one-time word.
    wc.on('console-message', (e) => {
      if (tab.interstitial && e.message.startsWith('brewse:action:')) m().interstitialAction(tab, e.message)
    })
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame || IGNORED_ERRORS.has(code) || url.startsWith('brewse:')) return
      if (isCertError(code)) return void m().showInterstitial(tab, 'cert', url, description)
      void m().inject(wc, errorPage({ kind: 'network', url, detail: description, code }))
    })
    wc.on('render-process-gone', (_e, details) => {
      info.loading = false
      info.audible = undefined
      m().changed()
      if (details.reason === 'clean-exit' || wc.isDestroyed()) return
      // The page stopped working. Show that, under the page's own address, and let reload bring it back.
      const url = info.url
      setTimeout(() => !wc.isDestroyed() && void wc.loadURL(`brewse://warning/crashed?u=${encodeURIComponent(url)}`).catch(() => {}), 50)
    })

    wc.setWindowOpenHandler(({ url, disposition }) => {
      // Pop-ups become tabs with the same owner and profile, so an agent's pop-up stays in the agent's sandbox.
      if (url.startsWith('brewse:')) return { action: 'deny' }
      const created = m().create({
        url,
        owner: info.owner,
        profile: info.profile,
        session: info.session,
        opener: info.id,
        activate: info.owner === 'user' && disposition !== 'background-tab',
      })
      m().emit('opened', { id: created.id, opener: info.id, url })
      return { action: 'deny' }
    })
    wc.debugger.on('message', (_e, method, params, sessionId) => {
      m().emit('cdp', { id: info.id, method, params, sessionId })
    })
    wc.debugger.on('detach', (_e, reason) => {
      tab.debuggerAttached = false
      m().emit('cdp-detached', { id: info.id, reason })
    })
    wc.on('context-menu', (_e, p) => Menu.buildFromTemplate(m().contextMenu(tab, wc, p)).popup())
  }

  private contextMenu(tab: Tab, wc: WebContents, p: Electron.ContextMenuParams): MenuItemConstructorOptions[] {
    const { info } = tab
    const items: MenuItemConstructorOptions[] = []
    const sep = () => items.length && items[items.length - 1].type !== 'separator' && items.push({ type: 'separator' })
    const newTab = (url: string) => this.create({ url, opener: info.id, activate: false, owner: info.owner, profile: info.profile })
    if (p.misspelledWord) {
      for (const word of p.dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => wc.replaceMisspelling(word) })
      if (!p.dictionarySuggestions.length) items.push({ label: 'No guesses found', enabled: false })
      items.push({ label: 'Learn Spelling', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) })
      sep()
    }
    if (p.linkURL) {
      items.push(
        { label: 'Open Link in New Tab', click: () => newTab(p.linkURL) },
        { label: 'Open Link in New Window', click: () => this.hooks.openWindow?.(p.linkURL, {}) },
        { label: 'Open Link in Private Window', click: () => this.hooks.openWindow?.(p.linkURL, { private: true }) },
        { type: 'separator' },
        { label: 'Download Linked File', click: () => wc.downloadURL(p.linkURL) },
        { label: 'Copy Link', click: () => clipboard.writeText(p.linkURL) },
      )
      sep()
    }
    if (p.mediaType === 'image' && p.srcURL) {
      items.push(
        { label: 'Open Image in New Tab', click: () => newTab(p.srcURL) },
        { label: 'Save Image As…', click: () => wc.downloadURL(p.srcURL) },
        { label: 'Copy Image', click: () => wc.copyImageAt(p.x, p.y) },
        { label: 'Copy Image Address', click: () => clipboard.writeText(p.srcURL) },
      )
      sep()
    }
    if (p.mediaType === 'video' || p.mediaType === 'audio') {
      const playing = !!(p.mediaFlags.isPaused === false)
      items.push({ label: playing ? 'Pause' : 'Play', click: () => wc.executeJavaScript(`(()=>{const m=document.elementFromPoint(${p.x},${p.y});if(m&&m.play){m.paused?m.play():m.pause()}})()`).catch(() => {}) })
      items.push({ label: p.mediaFlags.isMuted ? 'Unmute' : 'Mute', click: () => wc.executeJavaScript(`(()=>{const m=document.elementFromPoint(${p.x},${p.y});if(m)m.muted=!m.muted})()`).catch(() => {}) })
      if (p.mediaType === 'video') items.push({ label: 'Picture in Picture', click: () => wc.executeJavaScript(`(()=>{const v=document.elementFromPoint(${p.x},${p.y});if(v&&v.requestPictureInPicture)v.requestPictureInPicture()})()`, true).catch(() => {}) })
      if (p.srcURL) items.push({ label: `Save ${p.mediaType === 'video' ? 'Video' : 'Audio'} As…`, click: () => wc.downloadURL(p.srcURL) })
      sep()
    }
    if (p.isEditable) {
      items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'selectAll' })
      sep()
    } else if (p.selectionText) {
      const text = p.selectionText.trim().replace(/\s+/g, ' ')
      items.push({ role: 'copy' }, { label: `Search Google for “${text.length > 24 ? `${text.slice(0, 24)}…` : text}”`, click: () => newTab(searchUrl(text)) })
      if (process.platform === 'darwin') items.push({ label: `Look Up “${text.length > 24 ? `${text.slice(0, 24)}…` : text}”`, click: () => wc.showDefinitionForSelection() })
      sep()
    }
    if (!p.linkURL && !p.isEditable && !p.selectionText && p.mediaType === 'none') {
      items.push(
        { label: 'Back', enabled: info.canGoBack, click: () => this.back(info.id) },
        { label: 'Forward', enabled: info.canGoForward, click: () => this.forward(info.id) },
        { label: 'Reload', click: () => this.reload(info.id) },
        { type: 'separator' },
        { label: 'Bookmark This Page', enabled: /^https?:/.test(info.url), click: () => this.hooks.bookmark?.(info.url, info.title) },
        { label: 'Save Page As…', click: () => wc.downloadURL(wc.getURL()) },
        { label: 'Print…', click: () => wc.print() },
        { label: 'View Page Source', enabled: /^https?:/.test(info.url), click: () => newTab(`view-source:${wc.getURL()}`) },
      )
      sep()
    }
    items.push({ label: 'Inspect Element', click: () => wc.inspectElement(p.x, p.y) })
    return items
  }

  private pending = false
  changed(): void {
    if (this.pending) return
    this.pending = true
    setImmediate(() => {
      this.pending = false
      this.emit('changed', this.state())
    })
  }
}
