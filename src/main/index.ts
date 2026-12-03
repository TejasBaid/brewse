import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BaseWindow, app, dialog, ipcMain, nativeTheme, protocol, session as electronSession, shell as shell_, systemPreferences, utilityProcess, type IpcMainInvokeEvent, type NavigationEntry, type Session, type WebContents } from 'electron'
import { Rpc, type RpcMessage } from '../shared/rpc'
import { DEFAULT_PROFILE, isPrivateProfile, isUserProfile, type CreateTabOptions, type Layout, type OverlayMode, type PasswordOffer, type TabsState, type WindowInfo } from '../shared/protocol'
import { installAdblock } from './adblock'
import { Downloads } from './downloads'
import { loadDotEnv } from './env'
import { Extensions } from './extensions'
import { importFrom, listImportSources, parsePasswordCsv, type SourceId } from './importer'
import { logPath, startLogging } from './logs'
import { installMenu } from './menu'
import { servePage } from './pages'
import { Passwords } from './passwords'
import { Permissions } from './permissions'
import { PrefStore } from './prefs'
import { SafeBrowsing } from './safebrowsing'
import { Shell } from './shell'
import { Sites } from './sites'
import { TabManager, type TabHooks } from './tabs'
import { initUpdater, type UpdateState } from './updater'
import { looksLikeUrl } from './url'
import { Vault, type KeyName } from './vault'

const outDir = import.meta.dirname
const argv = process.argv.slice(1)
const headless = argv.includes('--headless')
const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const shotPath = flag('shot')
let quitting = false
const selfTest = process.argv.some((a) => a === '--selftest' || a.startsWith('--selftest='))
const startUrl = flag('url')
const PANEL_WIDTH = 400

if (flag('user-data')) app.setPath('userData', flag('user-data')!)
// A capture run keeps drawing when other windows cover it; otherwise the capture waits until it is uncovered.
if (shotPath || selfTest) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
}
app.setName('Brewse')
// Brewse's own pages (warnings, a crashed page) live under brewse://, an origin no site can reach.
protocol.registerSchemesAsPrivileged([{ scheme: 'brewse', privileges: { standard: true, secure: true } }])

// Links and files opened from other apps can arrive before the window exists; they wait for it.
const opened: string[] = []
let openExternal: ((url: string) => void) | null = null
app.on('open-url', (e, url) => {
  e.preventDefault()
  if (openExternal) openExternal(url)
  else opened.push(url)
})
app.on('open-file', (e, path) => {
  e.preventDefault()
  const url = `file://${encodeURI(path)}`
  if (openExternal) openExternal(url)
  else opened.push(url)
})

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  void main()
}

/** One browser window: its frame and layers, and its tabs. */
interface Win {
  id: number
  shell: Shell
  tabs: TabManager
  private: boolean
  profile: string
  actions: Actions
}

export interface Actions {
  togglePanel: () => void
  ask: () => void
  newTab: () => void
  address: () => void
  overview: () => void
  tasks: () => void
  library: (section?: 'history' | 'bookmarks' | 'downloads') => void
  settings: (section?: string) => void
  find: () => void
}

async function main(): Promise<void> {
  loadDotEnv([process.cwd(), app.getAppPath(), app.getPath('userData')])
  if (headless) app.dock?.hide()
  await app.whenReady()

  const userData = app.getPath('userData')
  mkdirSync(userData, { recursive: true })
  const prefs = new PrefStore(userData)
  startLogging(userData, { sendCrashes: prefs.data.sendCrashes })
  const theme = flag('theme') ?? prefs.data.theme
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system'

  // ---- what every window shares -------------------------------------------------
  const vault = new Vault(userData)
  const sites = new Sites(userData)
  const downloads = new Downloads(userData)
  const passwords = new Passwords(join(userData, 'logins.bin'))
  const extensions = new Extensions(join(userData, 'extensions'))
  const allowed = new Set<string>()
  // A certificate that cannot be trusted is refused, unless the user chose, on the warning, to go on to that site anyway.
  app.on('certificate-error', (event, _wc, url, _error, _cert, callback) => {
    let host = ''
    try {
      host = new URL(url).host
    } catch {}
    if (host && allowed.has(`cert:${host}`)) {
      event.preventDefault()
      callback(true)
    } else callback(false)
  })
  const makeSafeBrowsing = () => new SafeBrowsing({ apiKey: prefs.data.safeBrowsing ? vault.get('SAFE_BROWSING_API_KEY') : undefined, dataDir: userData, clientId: 'brewse', clientVersion: app.getVersion() })
  let safeBrowsing = makeSafeBrowsing()
  if (!headless) safeBrowsing.start()

  const windows = new Map<number, Win>()
  let lastFocused: Win | null = null
  const allWins = () => [...windows.values()]
  /** The window a request from an interface layer came from. */
  const winOf = (sender: WebContents): Win | undefined => allWins().find((w) => w.shell.ui.webContents === sender || w.shell.overlay.webContents === sender)
  const winOfTab = (id: string): Win | undefined => allWins().find((w) => w.tabs.has(id))
  const tabOfWc = (wc: WebContents) => {
    for (const w of allWins()) {
      const tab = w.tabs.byWebContents(wc)
      if (tab) return { w, tab }
    }
    return undefined
  }
  /** The window the user is in: the focused one, else the last one they were in. */
  const focused = (): Win | undefined => {
    const base = BaseWindow.getFocusedWindow()
    return allWins().find((w) => w.shell.win === base) ?? (lastFocused && windows.has(lastFocused.id) ? lastFocused : allWins()[0])
  }
  /** Where a task's own pages open: the window the user is in, unless it is private. */
  const taskWindow = (): Win => {
    const f = focused()
    return f && !f.private ? f : (allWins().find((w) => !w.private) ?? newWindow({}))
  }
  const broadcast = (channel: string, data: unknown) => {
    for (const w of allWins()) w.shell.send(channel, data)
  }

  const permissions = new Permissions(sites, (wc) => {
    const found = tabOfWc(wc)
    return found && found.tab.info.owner === 'user' ? found.tab.info.id : undefined
  })
  permissions.on('prompt', (p) => winOfTab(p.tab)?.shell.send('perm:prompt', p))
  permissions.on('answered', (id) => broadcast('perm:answered', { id }))
  downloads.on('changed', (list) => broadcast('downloads:state', list))
  // A download that starts is shown where the user is, once, so they know it is happening.
  downloads.on('started', () => focused()?.shell.send('downloads:started', {}))

  const userSessions = new Set<Session>()
  const hooks: TabHooks = {
    prepareSession: (ses, profile) => {
      ses.protocol.handle('brewse', (request) => servePage(request))
      installAdblock(ses, profile, userData)
      downloads.watch(ses, { private: isPrivateProfile(profile) })
      if (isUserProfile(profile) || isPrivateProfile(profile)) permissions.install(ses, { private: isPrivateProfile(profile) })
      if (isUserProfile(profile)) {
        userSessions.add(ses)
        void extensions.loadInto(ses).catch((e) => console.error('[brewse] extensions:', (e as Error).message))
      }
    },
    checkUrl: (url) => (safeBrowsing.enabled ? safeBrowsing.check(url) : Promise.resolve(null)),
    allowed,
    zoomFor: (host) => sites.zoom(host),
    saveZoom: (host, level) => sites.setZoom(host, level),
    pagePreload: join(outDir, '../preload/page.cjs'),
    openWindow: (url, opts) => {
      const w = newWindow({ private: opts.private })
      w.tabs.navigate(w.tabs.activeId!, url)
    },
    bookmark: (url, title) => void addBookmark(url, title),
  }

  // ---- core process ----------------------------------------------------------
  const coreProc = utilityProcess.fork(join(outDir, 'core.js'), [], {
    serviceName: 'Brewse Core',
    stdio: 'inherit',
    env: { ...process.env, ...vault.env(), BREWSE_USER_DATA: userData, BREWSE_HEADLESS: headless ? '1' : '', BREWSE_APP_ROOT: app.getAppPath() },
  })
  const core = new Rpc((m) => coreProc.postMessage(m))
  coreProc.on('message', (m: RpcMessage) => core.receive(m))
  const coreReady = new Promise<void>((resolve) => core.on('ready', () => resolve()))
  coreProc.on('exit', (code) => console.error(`[brewse] core process exited with code ${code}`))

  const addBookmark = async (url: string, title: string) => {
    await coreReady
    await core.call('bookmarks.add', { url, title }).catch(() => {})
    broadcast('bookmarks:changed', {})
  }

  // The core reaches tabs by id, wherever they are; a task's new pages open in the window the user is in.
  const byId = (id: string) => {
    const w = winOfTab(id)
    if (!w) throw new Error(`no tab ${id}`)
    return w.tabs
  }
  core.handle('tabs.create', (o: CreateTabOptions) => taskWindow().tabs.create(o))
  core.handle('tabs.close', ({ id }) => winOfTab(id)?.tabs.close(id))
  core.handle('tabs.list', (): TabsState => ({ tabs: allWins().flatMap((w) => w.tabs.state().tabs), activeId: focused()?.tabs.activeId ?? null }))
  core.handle('tabs.get', ({ id }) => winOfTab(id)?.tabs.info(id) ?? null)
  core.handle('tabs.activate', ({ id }) => winOfTab(id)?.tabs.activate(id))
  core.handle('tabs.navigate', ({ id, url }) => byId(id).navigate(id, url))
  core.handle('tabs.back', ({ id }) => byId(id).back(id))
  core.handle('tabs.forward', ({ id }) => byId(id).forward(id))
  core.handle('tabs.reload', ({ id }) => byId(id).reload(id))
  core.handle('tabs.setBusy', ({ id, busy }) => winOfTab(id)?.tabs.setBusy(id, busy))
  core.handle('tabs.capture', async ({ id, rect }) => {
    const image = await byId(id).webContents(id).capturePage(rect, { stayHidden: true })
    return image.toJPEG(70).toString('base64')
  })
  core.handle('cdp.attach', ({ id }) => byId(id).attachDebugger(id))
  core.handle('cdp.send', ({ id, method, params, sessionId }) => byId(id).cdp(id, method, params, sessionId))
  // Tasks keep the files they make in ~/Brewse, one folder each. A profile given on the command line keeps them inside that profile.
  const workRoot = process.env['BREWSE_WORK_DIR'] ?? (flag('user-data') ? join(userData, 'Tasks') : join(app.getPath('home'), 'Brewse'))
  core.handle('app.info', () => ({ userData, headless, version: app.getVersion(), activeTab: focused()?.tabs.activeId ?? null, workRoot, keepTasksDays: prefs.data.keepTasksDays, keepHistoryDays: prefs.data.keepHistoryDays }))
  // Test windows only: answer every question a task asks with yes, so a capture run can reach its end.
  // Never honoured in a normal window, where the user must be the one to answer.
  const testApprove = argv.includes('--test-approve-all') && (!!shotPath || selfTest)
  core.on('ui', ({ channel, data }) => {
    if (testApprove && channel === 'core:agent' && data?.type === 'approval') setTimeout(() => void core.call('agent.approve', { session: data.session, id: data.id, allow: true }).catch(() => {}), 1500)
    if (process.env['BREWSE_TIMING'] && channel === 'core:agent' && !['text', 'thinking'].includes(data?.type)) console.log('[brewse] agent', JSON.stringify(data).slice(0, 200))
    broadcast(channel, data)
  })

  // ---- windows -------------------------------------------------------------------

  function openWindow(opts: { private?: boolean; profile?: string; quiet?: boolean; show?: boolean }): Win {
    const profile = opts.private ? `private-${Date.now().toString(36)}` : (opts.profile ?? DEFAULT_PROFILE)
    const first = windows.size === 0
    const shell = new Shell({ headless: headless && first, outDir, quiet: opts.quiet })
    const tabs = new TabManager(shell, hooks, profile)
    const w: Win = { id: shell.win.id, shell, tabs, private: !!opts.private, profile, actions: null as unknown as Actions }
    w.actions = actionsFor(w)
    windows.set(w.id, w)
    shell.onLayout = () => tabs.relayout()
    shell.onDockHidden = () => {
      if (!shell.overlayOpen) tabs.active()?.view?.webContents.focus()
    }
    // A new window sits a little below and to the right of the one it came from.
    const from = !first ? focused() : undefined
    if (from && from !== w) {
      const [x, y] = from.shell.win.getPosition()
      shell.win.setPosition(x + 28, y + 28)
    }
    shell.win.on('focus', () => {
      lastFocused = w
    })
    lastFocused = w

    tabs.on('cdp', (e) => core.emit('cdp', e))
    tabs.on('cdp-detached', (e) => core.emit('cdp.detached', e))
    tabs.on('closed', (id) => {
      core.emit('tab.closed', { id })
      if (quitting || shell.win.isDestroyed() || tabs.state().tabs.some((t) => t.owner === 'user')) return
      // Closing the last tab of one window among several closes that window; the only window always keeps a tab.
      if (windows.size > 1 && !tabs.state().tabs.length) setImmediate(() => !shell.win.isDestroyed() && shell.win.close())
      else if (shell.win.isVisible()) setImmediate(() => (shell.layout.mode === 'browse' ? w.actions.newTab() : tabs.create({ activate: false })))
    })
    tabs.on('opened', (e) => core.emit('tab.opened', e))
    tabs.on('adopted', (id) => core.emit('tab.adopted', { id }))
    tabs.on('visit', (e) => !w.private && core.emit('history.visit', e))
    tabs.on('title', (e) => !w.private && core.emit('history.title', e))
    tabs.on('favicon', (e) => !w.private && core.emit('history.favicon', e))
    tabs.on('found', (e) => e.id === tabs.activeId && shell.send('find:result', e))
    tabs.on('changed', (state: TabsState) => {
      shell.send('tabs:state', state)
      saveSession()
    })
    tabs.on('thumb', ({ url, jpeg }: { url: string; jpeg: Buffer }) => saveThumb(url, jpeg))

    shell.win.on('close', () => {
      if (quitting) return
      // A task working in this window carries on in another one, if there is another one.
      const other = allWins().find((x) => x !== w && !x.private)
      if (other) for (const t of tabs.state().tabs) if (t.owner === 'agent') moveTab(t.id, other)
      // The window's tabs can be brought back, until Brewse quits.
      if (!w.private) closedWindows.push(windowState(w))
    })
    shell.win.on('closed', () => {
      for (const t of tabs.state().tabs) core.emit('tab.closed', { id: t.id })
      windows.delete(w.id)
      // A private window's cookies and storage go with it.
      if (w.private) void electronSession.fromPartition(`brewse-${profile}`).clearStorageData().catch(() => {})
      if (!windows.size && !quitting) app.quit()
      saveSession()
    })
    return w
  }

  const closedWindows: SavedWindow[] = []

  /** A window the user asked for: it opens on a new tab, as every window does. */
  function newWindow(opts: { private?: boolean; profile?: string } = {}): Win {
    const w = openWindow(opts)
    w.tabs.create({})
    return w
  }

  /** Move a tab, page and all, to another window. */
  function moveTab(id: string, to: Win, opts: { activate?: boolean } = {}): void {
    const from = winOfTab(id)
    if (!from || from === to) return
    const tab = from.tabs.release(id)
    if (tab) to.tabs.accept(tab, opts)
  }

  // ---- the interface layer of each window ----------------------------------------------

  const ctx = (e: IpcMainInvokeEvent): Win => {
    const w = winOf(e.sender)
    if (!w) throw new Error('not a Brewse window')
    return w
  }
  const handle = (channel: string, fn: (w: Win, payload: any) => unknown) => ipcMain.handle(channel, (e, payload) => fn(ctx(e), payload))

  function actionsFor(w: Win): Actions {
    const { shell, tabs } = w
    const openDock = (scope?: 'task') => {
      // From the overview, asking goes back to the page first: the field belongs to the page.
      if (shell.layout.mode !== 'browse' && shell.layout.mode !== 'chat') shell.setLayout({ mode: 'browse' })
      if (shell.layout.mode === 'chat') {
        // In chat mode the composer is already on screen.
        shell.ui.webContents.focus()
        shell.ui.webContents.send('app:focus-composer', {})
      } else shell.overlay.webContents.send('dock:show', { scope })
    }
    const toggleMode = (mode: Layout['mode']) => {
      shell.hideOverlay()
      shell.setLayout(shell.layout.mode === mode ? { mode: 'browse' } : { mode, panel: 0, peek: null })
      shell.ui.webContents.focus()
    }
    return {
      togglePanel: () => shell.setLayout({ panel: shell.layout.panel === 0 ? PANEL_WIDTH : 0 }),
      ask: () => (w.private ? undefined : openDock()),
      /** A new tab is a tab: it opens on the start page with the address field ready. */
      newTab: () => {
        shell.hideOverlay()
        // One empty tab is enough; asking again goes back to it.
        const empty = tabs.state().tabs.find((t) => t.owner === 'user' && tabs.isBlank(t.id))
        if (empty) tabs.activate(empty.id)
        else tabs.create({})
        shell.ui.webContents.focus()
        shell.ui.webContents.send('app:focus-address', {})
      },
      /** Edit the address of the tab in view. */
      address: () => {
        if (shell.layout.mode === 'browse' && tabs.isBlank(tabs.activeId)) {
          shell.ui.webContents.focus()
          shell.ui.webContents.send('app:focus-address', {})
        } else if (shell.layout.mode === 'browse' && tabs.activeId) {
          // The window knows where the tab's word is; it asks for the field to open there.
          shell.ui.webContents.send('app:edit-address', {})
        } else w.actions.newTab()
      },
      overview: () => {
        // Take a fresh picture of the page in view before it gives way to the overview.
        if (shell.layout.mode === 'browse') void tabs.snapshot(tabs.activeId)
        toggleMode('overview')
      },
      /** Every task there has been: running, finished and put away. */
      tasks: () => toggleMode('tasks'),
      library: (section) => {
        if (shell.layout.mode !== 'library') toggleMode('library')
        shell.ui.webContents.focus()
        if (section) shell.ui.webContents.send('app:library', { section })
      },
      settings: (section) => {
        if (shell.layout.mode !== 'settings') toggleMode('settings')
        if (section) shell.ui.webContents.send('app:settings-section', { section })
      },
      find: () => {
        if (shell.layout.mode !== 'browse' || !tabs.activeId || tabs.isBlank(tabs.activeId)) return
        shell.ui.webContents.focus()
        shell.ui.webContents.send('find:open', {})
      },
    }
  }

  handle('tabs:state', (w) => w.tabs.state())
  handle('tabs:create', (w, o: CreateTabOptions) => w.tabs.create(o ?? {}))
  handle('tabs:close', (w, id: string) => (w.tabs.has(id) ? w.tabs.close(id) : winOfTab(id)?.tabs.close(id)))
  handle('tabs:activate', (w, id: string) => {
    // A task's page shown from another window comes to this one.
    if (!w.tabs.has(id)) moveTab(id, w)
    w.tabs.activate(id)
  })
  handle('tabs:navigate', (w, { id, input }: { id?: string; input: string }) => {
    const target = id ?? w.tabs.activeId
    if (target) w.tabs.navigate(target, input)
    else w.tabs.create({ url: input })
  })
  const activeOr = (w: Win, id?: string) => id ?? w.tabs.activeId!
  handle('tabs:back', (w, id?: string) => w.tabs.back(activeOr(w, id)))
  handle('tabs:forward', (w, id?: string) => w.tabs.forward(activeOr(w, id)))
  handle('tabs:reload', (w, id?: string) => w.tabs.reload(activeOr(w, id)))
  handle('tabs:stop', (w, id?: string) => w.tabs.stop(activeOr(w, id)))
  handle('tabs:move', (w, { id, to }: { id: string; to: number }) => w.tabs.move(id, to))
  handle('tabs:pin', (w, { id, pinned }: { id: string; pinned: boolean }) => w.tabs.setPinned(id, pinned))
  handle('tabs:mute', (w, { id, muted }: { id: string; muted: boolean }) => w.tabs.setMuted(id, muted))
  handle('tabs:reopen', (w) => w.tabs.reopen())
  handle('tabs:zoom', (w, step: number) => w.tabs.activeId && w.tabs.zoom(w.tabs.activeId, step))
  /** A page a task was working in becomes the user's. */
  handle('tabs:adopt', (w, { id, activate }: { id: string; activate?: boolean }) => {
    if (!w.tabs.has(id)) moveTab(id, w)
    w.tabs.adopt(id)
    if (activate) {
      w.tabs.activate(id)
      w.shell.setLayout({ mode: 'browse', panel: PANEL_WIDTH })
    }
  })
  handle('tabs:sleep', (w, ids: string[]) => {
    for (const id of Array.isArray(ids) ? ids : []) winOfTab(id)?.tabs.sleep(id)
  })
  handle('tabs:move-to-window', (w, { id, private: _p }: { id: string; private?: boolean }) => {
    const to = newWindow({ profile: w.profile })
    const blank = to.tabs.activeId
    moveTab(id, to, { activate: true })
    if (blank && to.tabs.isBlank(blank)) to.tabs.close(blank)
  })
  handle('tabs:print', (w) => w.tabs.active()?.view?.webContents.print())
  handle('layout:get', (w) => w.shell.layout)
  handle('layout:set', (w, patch: Partial<Layout>) => w.shell.setLayout(patch))
  handle('find:query', (w, { text, forward, findNext }: { text: string; forward?: boolean; findNext?: boolean }) => w.tabs.activeId && w.tabs.find(w.tabs.activeId, text, { forward, findNext }))
  handle('find:stop', (w) => w.tabs.activeId && w.tabs.stopFind(w.tabs.activeId))
  handle('overlay:open', (w, { mode, anchor }: { mode: OverlayMode; anchor?: { x: number; y: number; width: number; height: number } }) => {
    if (mode === 'new-tab') return w.actions.newTab()
    if (mode === 'address') {
      if (w.tabs.isBlank(w.tabs.activeId) || !w.tabs.activeId) return w.actions.address()
      return w.shell.showOverlay('address', { url: w.tabs.active()?.info.url ?? '', anchor })
    }
    w.shell.showOverlay(mode, {})
  })
  handle('tabs:new', (w) => w.actions.newTab())
  // A local record of where clicks landed in the interface, for checking a report that a control did nothing.
  // Only kept when running from source, and never more than a few hundred lines.
  const clickLog = join(userData, 'clicks.log')
  ipcMain.handle('app:click-log', (_e, line: string) => {
    if (app.isPackaged || typeof line !== 'string') return
    try {
      if (existsSync(clickLog) && statSync(clickLog).size > 60_000) writeFileSync(clickLog, '')
      appendFileSync(clickLog, `${new Date().toISOString()} ${line.slice(0, 200)}\n`)
    } catch {}
  })
  handle('overlay:close', (w) => {
    w.shell.hideOverlay()
    w.tabs.active()?.view?.webContents.focus()
  })
  handle('overlay:submit', (w, s: { kind: string; text?: string; url?: string; tabId?: string; mode: OverlayMode }) => {
    w.shell.hideOverlay()
    if (s.kind === 'tab' && s.tabId) {
      if (!w.tabs.has(s.tabId)) moveTab(s.tabId, w)
      return w.tabs.activate(s.tabId)
    }
    if (s.kind === 'ask') {
      if (w.private) return
      // Typed into the address field or a new tab, a request is a task of its own, never a reply to the conversation on screen.
      // Asked from an empty tab, the empty tab has done its job: it gives way to the task, unless it is the only tab there is.
      const blank = w.tabs.isBlank(w.tabs.activeId) && w.tabs.state().tabs.filter((t) => t.owner === 'user').length > 1 ? w.tabs.activeId : null
      w.shell.overlay.webContents.send('dock:run', { prompt: s.text ?? '', closeBlank: blank })
      return
    }
    const input = s.url ?? s.text ?? ''
    if (s.mode === 'address' && w.tabs.activeId) w.tabs.navigate(w.tabs.activeId, input)
    else w.tabs.create({ url: input })
  })
  handle('dock:open', (w, p?: { scope?: 'task' }) => {
    if (w.private) return
    if (w.shell.layout.mode !== 'browse' && w.shell.layout.mode !== 'chat') w.shell.setLayout({ mode: 'browse' })
    if (w.shell.layout.mode === 'chat') {
      w.shell.ui.webContents.focus()
      w.shell.ui.webContents.send('app:focus-composer', {})
    } else w.shell.overlay.webContents.send('dock:show', { scope: p?.scope })
  })
  handle('dock:size', (w, spec: { px?: number; fraction?: number; focus?: boolean }) => {
    if (process.env['BREWSE_TIMING']) console.log('[brewse] dock size', JSON.stringify(spec))
    w.shell.sizeDock(spec ?? {})
  })
  ipcMain.handle('core:call', async (_e, { method, params }: { method: string; params?: unknown }) => {
    // The core starts a moment after the window; early calls wait for it.
    await coreReady
    return core.call(method, params)
  })
  handle('app:info', (w): { version: string; headless: boolean; activeTab: string | null; window: WindowInfo; profileName?: string } => ({
    version: app.getVersion(),
    headless,
    activeTab: w.tabs.activeId,
    window: { id: w.id, private: w.private, profile: w.profile },
    profileName: prefs.data.profiles.find((p) => p.id === w.profile)?.name,
  }))
  handle('app:window', (w, action: 'close' | 'minimize' | 'zoom') => w.shell.windowAction(action))
  // Open a task as a place: its conversation fills the card and its pages float beside it.
  handle('app:open-task', (w, { id, peeks }: { id: string; peeks?: string[] }) => {
    // Its pages may be in another window; they come here to be shown.
    for (const t of peeks ?? []) if (!w.tabs.has(t)) moveTab(t, w)
    w.shell.setLayout({ mode: 'chat', panel: 0, peeks: peeks ?? [] })
    w.shell.send('app:open-task', { id })
    w.shell.ui.webContents.focus()
  })
  // A conversation that belongs to a page opens beside that page.
  handle('app:open-thread', (w, { id, tab }: { id: string; tab: string }) => {
    if (tab && !w.tabs.has(tab)) moveTab(tab, w)
    if (w.tabs.get(tab)) w.tabs.activate(tab)
    w.shell.setLayout({ mode: 'browse', panel: PANEL_WIDTH })
    w.shell.send('app:open-thread', { id })
  })
  // Reading a result in one layer marks it read in the others.
  ipcMain.handle('app:seen', (_e, id: string) => broadcast('app:seen', { id }))
  handle('app:find', (w) => w.actions.find())
  handle('app:overview', (w) => w.actions.overview())
  handle('app:tasks', (w) => w.actions.tasks())
  handle('app:library', (w, section?: 'history' | 'bookmarks' | 'downloads') => w.actions.library(section))
  handle('app:settings', (w, section?: string) => w.actions.settings(section))
  handle('app:new-window', (_w, opts: { private?: boolean; profile?: string } = {}) => void newWindow({ private: opts?.private, profile: opts?.profile }))
  // Files a task has made: open one, or show it in Finder. Only things that exist, and only by full path.
  ipcMain.handle('app:reveal', (_e, path: string) => {
    if (typeof path === 'string' && path.startsWith('/') && existsSync(path)) shell_.showItemInFolder(path)
  })
  handle('app:open-file', (w, path: string) => {
    if (typeof path !== 'string' || !path.startsWith('/') || !existsSync(path)) return
    // Pages open in a tab, where they can be looked at; everything else opens in its own application.
    if (/\.(html?|pdf|svg|png|jpe?g|gif|webp|txt|md|json|csv)$/i.test(path)) w.tabs.create({ url: `file://${encodeURI(path)}` })
    else void shell_.openPath(path)
  })

  // Pictures of the pages you have been to, kept by address for the new tab page.
  const thumbDir = join(userData, 'thumbs')
  const thumbFile = (url: string) => join(thumbDir, `${createHash('sha1').update(url).digest('hex')}.jpg`)
  const thumbSaved = new Map<string, number>()
  const saveThumb = (url: string, jpeg: Buffer) => {
    if (headless || Date.now() - (thumbSaved.get(url) ?? 0) < 60_000) return
    thumbSaved.set(url, Date.now())
    try {
      mkdirSync(thumbDir, { recursive: true })
      writeFileSync(thumbFile(url), jpeg)
    } catch {}
  }
  ipcMain.handle('app:thumbs', (_e, urls: string[]) => {
    const out: Record<string, string> = {}
    for (const url of Array.isArray(urls) ? urls.slice(0, 24) : []) {
      try {
        if (existsSync(thumbFile(url))) out[url] = `data:image/jpeg;base64,${readFileSync(thumbFile(url)).toString('base64')}`
      } catch {}
    }
    return out
  })
  handle('tabs:thumbs', (w) => Object.fromEntries(w.tabs.thumbs))
  ipcMain.handle('app:classify', (_e, text: string) => ({ url: looksLikeUrl(text) }))

  // ---- downloads, permissions, passwords --------------------------------------------------

  ipcMain.handle('downloads:list', () => downloads.all())
  ipcMain.handle('downloads:act', (_e, { id, action }: { id: string; action: 'keep' | 'cancel' | 'pause' | 'resume' | 'open' | 'reveal' | 'forget' }) => {
    if (['keep', 'cancel', 'pause', 'resume', 'open', 'reveal', 'forget'].includes(action)) downloads[action](id)
  })
  ipcMain.handle('downloads:clear', () => downloads.clear())
  ipcMain.handle('perm:list', () => permissions.open())
  ipcMain.handle('perm:answer', (_e, { id, allow, remember }: { id: string; allow: boolean; remember: boolean }) => permissions.answer(id, !!allow, !!remember))
  ipcMain.handle('sites:list', () => sites.list())
  ipcMain.handle('sites:forget', (_e, origin: string) => sites.forget(origin))
  ipcMain.handle('sites:decide', (_e, { origin, permission, decision }) => sites.decide(origin, permission, decision))

  // A login typed into one of the user's pages, waiting for them to say whether to save it. Kept in memory only.
  const typed = new Map<string, { origin: string; username: string; password: string }>()
  const originOf = (url: string) => {
    try {
      return new URL(url).origin
    } catch {
      return ''
    }
  }
  /** Only the user's own tabs, in profiles that keep things, take part in saving and filling passwords. */
  const loginTab = (wc: WebContents) => {
    const found = tabOfWc(wc)
    if (!found || found.tab.info.owner !== 'user' || !isUserProfile(found.tab.info.profile)) return undefined
    const origin = originOf(wc.getURL())
    return origin.startsWith('https:') || origin.startsWith('http://localhost') ? { ...found, origin } : undefined
  }
  ipcMain.on('page:login-form', (e) => {
    const found = loginTab(e.sender)
    if (!found) return
    let logins: { id: string; username: string }[] = []
    try {
      logins = passwords.find(found.origin).map((l) => ({ id: l.id, username: l.username }))
    } catch {}
    if (logins.length) found.w.shell.send('pw:offer', { tab: found.tab.info.id, origin: found.origin, kind: 'fill', logins } satisfies PasswordOffer)
  })
  ipcMain.on('page:credentials', (e, p: { username?: unknown; password?: unknown }) => {
    const found = loginTab(e.sender)
    if (!found || typeof p?.password !== 'string' || !p.password || p.password.length > 512) return
    const username = typeof p.username === 'string' ? p.username.slice(0, 256) : ''
    try {
      if (passwords.isNever(found.origin) || passwords.isKnown(found.origin, username, p.password)) return
    } catch {
      return
    }
    typed.set(found.tab.info.id, { origin: found.origin, username, password: p.password })
    found.w.shell.send('pw:offer', { tab: found.tab.info.id, origin: found.origin, kind: 'save', username } satisfies PasswordOffer)
  })
  ipcMain.handle('pw:save', (_e, { tab }: { tab: string }) => {
    const t = typed.get(tab)
    typed.delete(tab)
    if (t) passwords.save(t.origin, t.username, t.password)
  })
  ipcMain.handle('pw:never', (_e, { tab }: { tab: string }) => {
    const t = typed.get(tab)
    typed.delete(tab)
    if (t) passwords.never(t.origin)
  })
  ipcMain.handle('pw:dismiss', (_e, { tab }: { tab: string }) => void typed.delete(tab))
  ipcMain.handle('pw:fill', (_e, { tab, id }: { tab: string; id: string }) => {
    // Filled only into the user's own page, at their asking, and only for the site the login was saved for.
    const t = winOfTab(tab)?.tabs.get(tab)
    const wc = t?.view?.webContents
    if (!t || !wc || t.info.owner !== 'user' || t.info.busy) return
    const login = passwords.find(originOf(wc.getURL())).find((l) => l.id === id)
    const password = login && passwords.password(login.id)
    if (!login || !password) return
    wc.send('page:fill', { username: login.username, password })
    passwords.touch(login.id)
  })
  ipcMain.handle('pw:list', () => {
    try {
      return passwords.list()
    } catch (e) {
      return { error: (e as Error).message }
    }
  })
  ipcMain.handle('pw:reveal', async (_e, id: string) => {
    // Seeing a saved password takes Touch ID, or the Mac's password where there is no Touch ID.
    try {
      if (systemPreferences.canPromptTouchID()) await systemPreferences.promptTouchID('show a saved password')
      else {
        const { response } = await dialog.showMessageBox({ type: 'question', buttons: ['Show', 'Cancel'], defaultId: 0, cancelId: 1, message: 'Show this saved password?' })
        if (response !== 0) return null
      }
    } catch {
      return null
    }
    return passwords.password(id) ?? null
  })
  ipcMain.handle('pw:remove', (_e, id: string) => passwords.remove(id))
  ipcMain.handle('pw:import-csv', async (e) => {
    const w = winOf(e.sender)
    const pick = await dialog.showOpenDialog(w!.shell.win, { title: 'Import passwords', filters: [{ name: 'CSV', extensions: ['csv'] }], properties: ['openFile'] })
    if (pick.canceled || !pick.filePaths[0]) return null
    const rows = parsePasswordCsv(readFileSync(pick.filePaths[0], 'utf8'))
    return { imported: passwords.importMany(rows), found: rows.length }
  })

  // ---- settings that live here -----------------------------------------------------------

  ipcMain.handle('prefs:get', () => prefs.data)
  ipcMain.handle('prefs:set', (_e, patch: Record<string, unknown>) => {
    const next = prefs.set(patch)
    if ('theme' in patch) nativeTheme.themeSource = next.theme
    if ('safeBrowsing' in patch) restartSafeBrowsing()
    if ('keepTasksDays' in patch || 'keepHistoryDays' in patch) void core.call('data.retention', { keepTasksDays: next.keepTasksDays, keepHistoryDays: next.keepHistoryDays }).catch(() => {})
    broadcast('prefs:changed', next)
    return next
  })
  const restartSafeBrowsing = () => {
    safeBrowsing.stop()
    safeBrowsing = makeSafeBrowsing()
    safeBrowsing.start()
  }
  ipcMain.handle('keys:status', () => ({ keys: vault.status(), safeBrowsing: safeBrowsing.enabled }))
  ipcMain.handle('keys:set', async (_e, { name, value }: { name: KeyName; value: string | null }) => {
    vault.set(name, value)
    if (name === 'SAFE_BROWSING_API_KEY') restartSafeBrowsing()
    else await core.call('keys.update', { [name]: vault.get(name) ?? '' })
    return vault.status()
  })
  ipcMain.handle('profiles:add', (_e, name: string) => {
    const clean = String(name ?? '').trim().slice(0, 40)
    if (!clean) return prefs.data.profiles
    const id = `user-${clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'profile'}-${Date.now().toString(36)}`
    prefs.set({ profiles: [...prefs.data.profiles, { id, name: clean }] })
    installMenu(menuDeps)
    return prefs.data.profiles
  })
  ipcMain.handle('profiles:remove', async (_e, id: string) => {
    const profile = prefs.data.profiles.find((p) => p.id === id)
    if (!profile) return prefs.data.profiles
    for (const w of allWins()) if (w.profile === id) w.shell.win.close()
    await electronSession.fromPartition(`persist:brewse-${id}`).clearStorageData().catch(() => {})
    prefs.set({ profiles: prefs.data.profiles.filter((p) => p.id !== id) })
    installMenu(menuDeps)
    return prefs.data.profiles
  })
  ipcMain.handle('browser:default', () => ({ http: app.isDefaultProtocolClient('http'), https: app.isDefaultProtocolClient('https'), packaged: app.isPackaged }))
  ipcMain.handle('browser:make-default', () => {
    // macOS asks the user to confirm. It only works for an installed (packaged) Brewse.
    app.setAsDefaultProtocolClient('http')
    app.setAsDefaultProtocolClient('https')
    return { http: app.isDefaultProtocolClient('http'), https: app.isDefaultProtocolClient('https') }
  })
  ipcMain.handle('ext:list', () => extensions.list())
  ipcMain.handle('ext:install', async (_e, input: string) => extensions.installFromWebStore(input, [...userSessions]))
  ipcMain.handle('ext:load-unpacked', async (e) => {
    const w = winOf(e.sender)
    const pick = await dialog.showOpenDialog(w!.shell.win, { title: 'Load an unpacked extension', properties: ['openDirectory'] })
    if (pick.canceled || !pick.filePaths[0]) return null
    return extensions.loadUnpacked(pick.filePaths[0], [...userSessions])
  })
  ipcMain.handle('ext:enable', (_e, { id, enabled }: { id: string; enabled: boolean }) => extensions.setEnabled(id, enabled, [...userSessions]))
  ipcMain.handle('ext:remove', (_e, id: string) => extensions.remove(id, [...userSessions]))
  ipcMain.handle('import:sources', () => listImportSources())
  ipcMain.handle('import:run', async (_e, { id, bookmarks, history, profile }: { id: SourceId; bookmarks: boolean; history: boolean; profile?: string }) => {
    const got = await importFrom(id, { bookmarks, history, profile })
    await coreReady
    const added = got.bookmarks.length ? await core.call<number>('bookmarks.addMany', { items: got.bookmarks }) : 0
    const visits = got.history.length ? await core.call<number>('history.import', { items: got.history }) : 0
    broadcast('bookmarks:changed', {})
    return { bookmarks: added, history: visits, warnings: got.warnings }
  })
  ipcMain.handle('data:clear', async (_e, what: { history?: boolean; cookies?: boolean; cache?: boolean; tasks?: boolean; downloads?: boolean; passwords?: boolean; sites?: boolean; since?: number }) => {
    const sessions = [electronSession.fromPartition('persist:brewse-default'), ...[...userSessions]]
    await coreReady
    if (what.history) {
      await core.call('history.clear', { since: what.since ?? 0 })
      rmSync(thumbDir, { recursive: true, force: true })
      for (const w of allWins()) w.tabs.closed.length = 0
    }
    if (what.cookies) for (const ses of sessions) await ses.clearStorageData().catch(() => {})
    if (what.cache) for (const ses of sessions) await ses.clearCache().catch(() => {})
    if (what.tasks) await core.call('tasks.clear')
    if (what.downloads) downloads.clear()
    if (what.sites) sites.clear()
    if (what.passwords) for (const l of passwords.list()) passwords.remove(l.id)
    broadcast('data:cleared', what)
  })
  ipcMain.handle('app:logs', () => shell_.showItemInFolder(logPath()))

  // ---- updates -------------------------------------------------------------------------
  let updateState: UpdateState = { status: 'disabled' }
  const updater = initUpdater({ channel: prefs.data.updateChannel, onState: (s) => broadcast('update:state', (updateState = s)) })
  ipcMain.handle('update:state', () => updateState)
  ipcMain.handle('update:check', () => updater.check())
  ipcMain.handle('update:install', () => {
    quitting = true
    updater.installNow()
  })

  const menuDeps = {
    focused: () => focused(),
    openWindow: (opts: { private?: boolean; profile?: string }) => void newWindow(opts),
    reopenWindow: () => reopenWindow(),
    profiles: () => prefs.data.profiles,
    exportPdf: (w: Win) => void exportPdf(w),
    moveToNewWindow: (w: Win) => {
      const id = w.tabs.activeId
      if (!id || w.tabs.state().tabs.filter((t) => t.owner === 'user').length < 2) return
      const to = newWindow({ profile: w.profile })
      const blank = to.tabs.activeId
      moveTab(id, to, { activate: true })
      if (blank && to.tabs.isBlank(blank)) to.tabs.close(blank)
    },
    bookmark: (w: Win) => {
      const info = w.tabs.active()?.info
      if (info && /^https?:/.test(info.url)) void addBookmark(info.url, info.title).then(() => w.shell.send('app:toast', { text: 'Bookmarked' }))
    },
  }
  installMenu(menuDeps)

  async function exportPdf(w: Win): Promise<void> {
    const tab = w.tabs.active()
    const wc = tab?.view?.webContents
    if (!tab || !wc) return
    const name = `${(tab.info.title || 'Page').replace(/[/:\\]+/g, '-').slice(0, 80)}.pdf`
    const pick = await dialog.showSaveDialog(w.shell.win, { defaultPath: join(app.getPath('downloads'), name), filters: [{ name: 'PDF', extensions: ['pdf'] }] })
    if (pick.canceled || !pick.filePath) return
    writeFileSync(pick.filePath, await wc.printToPDF({ printBackground: true }))
  }

  // ---- sessions: what was open, kept across quitting and crashing -------------------------

  interface SavedTab {
    url: string
    title: string
    pinned?: boolean
    entries?: { url: string; title: string }[]
    index?: number
  }
  interface SavedWindow {
    profile: string
    tabs: SavedTab[]
    active: number
    bounds?: { x: number; y: number; width: number; height: number }
  }

  const sessionFile = join(userData, 'session.json')
  function windowState(w: Win): SavedWindow {
    const state = w.tabs.state()
    const user = state.tabs.filter((t) => t.owner === 'user' && /^(https?|file):/.test(t.url))
    return {
      profile: w.profile,
      tabs: user.map((t) => {
        const saved = w.tabs.get(t.id) ? w.tabs.history(w.tabs.get(t.id)!) : undefined
        // The back-and-forward list is kept, short and without page state, so it restores quickly.
        const entries = saved?.entries.slice(-20).map((e) => ({ url: e.url, title: e.title }))
        const index = saved ? Math.max(0, saved.index - (saved.entries.length - (entries?.length ?? 0))) : undefined
        return { url: t.url, title: t.title, pinned: t.pinned, entries, index }
      }),
      active: Math.max(0, user.findIndex((t) => t.id === state.activeId)),
      bounds: w.shell.win.getBounds(),
    }
  }
  let saveTimer: NodeJS.Timeout | null = null
  function saveSession(): void {
    if (headless || quitting) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      const saved = allWins()
        .filter((w) => !w.private)
        .map(windowState)
      if (!saved.length) return
      try {
        writeFileSync(`${sessionFile}.tmp`, JSON.stringify({ version: 2, windows: saved }))
        // Written in one step, so a crash mid-save never leaves a broken file behind.
        renameSync(`${sessionFile}.tmp`, sessionFile)
      } catch {}
    }, 800)
  }
  function loadSession(): SavedWindow[] | null {
    if (!existsSync(sessionFile)) return null
    try {
      const raw = JSON.parse(readFileSync(sessionFile, 'utf8')) as { version?: number; windows?: SavedWindow[]; tabs?: SavedTab[]; active?: number }
      // The first version kept one window's tabs.
      if (!raw.version && raw.tabs) return [{ profile: DEFAULT_PROFILE, tabs: raw.tabs, active: raw.active ?? 0 }]
      return raw.windows ?? null
    } catch {
      return null
    }
  }
  function restoreWindow(saved: SavedWindow, w?: Win): Win {
    const profile = saved.profile === DEFAULT_PROFILE || prefs.data.profiles.some((p) => p.id === saved.profile) ? saved.profile : DEFAULT_PROFILE
    const win = w ?? openWindow({ profile })
    if (saved.bounds && saved.bounds.width > 400) win.shell.win.setBounds(saved.bounds)
    // Only the active tab loads; the rest stay asleep until clicked.
    const infos = saved.tabs.map((t) => win.tabs.createAsleep(t.url, t.title, { pinned: t.pinned, saved: t.entries?.length ? { entries: t.entries as NavigationEntry[], index: Math.min(t.index ?? t.entries.length - 1, t.entries.length - 1) } : undefined }))
    if (infos.length) win.tabs.activate(infos[Math.min(saved.active, infos.length - 1)].id)
    else win.tabs.create({})
    return win
  }
  function reopenWindow(): void {
    const saved = closedWindows.pop()
    if (saved) restoreWindow(saved)
  }

  // ---- startup windows and tabs ------------------------------------------------------------
  const first = openWindow({ quiet: (!!shotPath || selfTest) && !argv.includes('--stay') })
  const { shell, tabs } = first
  openExternal = (url) => {
    const w = focused() ?? first
    if (w.tabs.isBlank(w.tabs.activeId)) w.tabs.navigate(w.tabs.activeId!, url)
    else w.tabs.create({ url })
    w.shell.win.show()
    w.shell.win.focus()
  }
  if (!headless) {
    const restored = startUrl ? null : loadSession()
    if (restored?.length) {
      restored.forEach((saved, i) => restoreWindow(saved, i === 0 ? first : undefined))
    } else {
      tabs.create(startUrl ? { url: startUrl } : {})
      // Development aid: open several tabs at once.
      for (const extra of (flag('urls') ?? '').split(',').filter(Boolean)) tabs.create({ url: extra, activate: false })
    }
    for (const url of opened.splice(0)) openExternal(url)
    setInterval(() => {
      for (const w of allWins()) w.tabs.sleepIdle(30 * 60_000)
    }, 5 * 60_000)
    // Keep the picture of the page in view reasonably fresh for the overview.
    setInterval(() => {
      for (const w of allWins()) if (w.shell.layout.mode === 'browse' && w.shell.win.isFocused()) void w.tabs.snapshot(w.tabs.activeId)
    }, 8000)
  }

  // Opening Brewse while a headless one is serving coding sessions turns that one into the visible app.
  let revealed = !headless
  app.on('second-instance', (_e, args) => {
    if (!revealed) {
      revealed = true
      void app.dock?.show()
      if (!tabs.state().tabs.some((t) => t.owner === 'user')) tabs.create({})
    }
    // A link handed to a second launch opens here.
    const url = args.find((a) => /^(https?|file):\/\//.test(a))
    if (url) openExternal?.(url)
    const w = focused() ?? first
    w.shell.win.show()
    w.shell.win.focus()
  })
  app.on('activate', () => {
    if (!windows.size) newWindow({})
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    // The session is saved as it stands at the moment of quitting, before windows start to close.
    if (!headless) {
      try {
        const saved = allWins()
          .filter((w) => !w.private)
          .map(windowState)
        if (saved.length) writeFileSync(sessionFile, JSON.stringify({ version: 2, windows: saved }))
      } catch {}
    }
    quitting = true
    coreProc.kill()
  })

  // Development aid: carry on the most recent stored task with a new message.
  const continueWith = flag('continue-latest')
  if (continueWith) setTimeout(() => shell.ui.webContents.send('app:dev-continue', { prompt: continueWith }), 3500)

  // Development aid: start an agent task at launch.
  const askPrompt = flag('ask')
  if (askPrompt) {
    setTimeout(() => {
      // `--ask-scope=page` asks on the page in view; `--ask-then=` follows up on the same page once the first answer is in.
      if (flag('ask-scope') === 'page') {
        shell.overlay.webContents.send('dock:dev-ask', { prompt: askPrompt, scope: 'page' })
        const then = flag('ask-then')
        if (then) {
          let sent = false
          core.on('ui', ({ channel, data }) => {
            if (sent || channel !== 'core:agent' || data?.type !== 'done') return
            sent = true
            setTimeout(() => shell.overlay.webContents.send('dock:dev-ask', { prompt: then, scope: 'page' }), 800)
          })
        }
        return
      }
      if (flag('mode') === 'dock') return shell.overlay.webContents.send('dock:run', { prompt: askPrompt })
      shell.setLayout({ panel: PANEL_WIDTH })
      shell.ui.webContents.send('app:ask', { prompt: askPrompt })
    }, 3000)
  }

  if (selfTest) {
    // Development aid: click through the window and check that each step did what was asked.
    void import('./selftest').then(async ({ selftest }) => {
      const failed = await selftest(shell, tabs, core, flag('selftest') === 'restore' ? 'restore' : 'all').catch((e) => {
        console.log(`FAIL  selftest stopped: ${(e as Error).stack ?? e}`)
        return 1
      })
      app.exit(failed ? 1 : 0)
    })
  }

  if (shotPath) {
    // Development aid: write PNGs of the UI layer and the active page, then quit.
    // The UI draws the page capture into the card so one image shows the whole window.
    let shot = false
    const actions = first.actions
    const takeShot = async () => {
      if (shot) return
      shot = true
      if (flag('shot-do') === 'panel') shell.setLayout({ panel: PANEL_WIDTH })
      if (flag('shot-do') === 'ask') actions.ask()
      if (flag('shot-do') === 'newtab') {
        actions.newTab()
        if (flag('shot-text')) setTimeout(() => shell.ui.webContents.send('app:dev-type', { text: flag('shot-text') }), 300)
        await new Promise((r) => setTimeout(r, 900))
      }
      if (flag('shot-do') === 'overview') actions.overview()
      for (const mode of ['tasks', 'library', 'settings'] as const) {
        if (flag('shot-do') === mode) {
          if (mode === 'tasks') actions.tasks()
          else if (mode === 'library') actions.library(flag('shot-section') as 'history' | undefined)
          else actions.settings(flag('shot-section'))
          await new Promise((r) => setTimeout(r, 900))
        }
      }
      if (flag('shot-do') === 'find') {
        actions.find()
        await new Promise((r) => setTimeout(r, 400))
        if (flag('shot-text')) shell.ui.webContents.send('find:dev-type', { text: flag('shot-text') })
        await new Promise((r) => setTimeout(r, 600))
      }
      if (flag('shot-do') === 'address') {
        actions.address()
        await new Promise((r) => setTimeout(r, 600))
      }
      if (flag('shot-do') === 'detail') shell.overlay.webContents.send('dock:dev-hover', {})
      await new Promise((r) => setTimeout(r, 500))
      // Only the page view and a task view have live pages on screen to draw in.
      const mode = shell.layout.mode
      const page = mode !== 'browse' && mode !== 'chat' ? undefined : mode === 'browse' && tabs.isBlank(tabs.activeId) ? undefined : (mode === 'chat' && shell.layout.peek ? tabs.get(shell.layout.peek) : tabs.active())?.view
      const pageShot = page ? (await page.webContents.capturePage()).toDataURL() : null
      const target = shell.overlayOpen || flag('shot-layer') === 'dock' ? shell.overlay : shell.ui
      target.webContents.send('app:devshot', { page: pageShot, card: flag('shot-layer') === 'dock' ? shell.dockOffset(shell.cardBounds()) : shell.cardBounds() })
      // A task view has more live pages than the large one: draw the small ones in as well.
      if (mode === 'chat' && target === shell.ui) {
        for (const tile of shell.tiles().slice(1)) {
          const view = tabs.get(tile.id)?.view
          if (view) target.webContents.send('app:devshot', { page: (await view.webContents.capturePage()).toDataURL(), card: shell.tileView(tile) })
        }
      }
      await new Promise((r) => setTimeout(r, 700))
      writeFileSync(shotPath, (await target.webContents.capturePage()).toPNG())
      if (!argv.includes('--stay')) app.quit()
    }
    // `--shot-on=result` waits for the dock's result sheet instead of a fixed delay.
    if (flag('shot-on') === 'result') shell.onDockSized = (spec) => spec.fraction === 0.5 && setTimeout(takeShot, 1500)
    // `--shot-on=task` goes on from the result into the task view and captures that.
    if (flag('shot-on') === 'task') {
      shell.onDockSized = (spec) => {
        if (spec.fraction !== 0.5) return
        shell.overlay.webContents.send('dock:dev-open', {})
        setTimeout(takeShot, 2600)
      }
    }
    // `--shot-on=done` waits for the task started with `--ask` to finish.
    if (flag('shot-on') === 'done') core.on('ui', ({ channel, data }) => channel === 'core:agent' && data?.type === 'done' && setTimeout(takeShot, 1500))
    setTimeout(takeShot, Number(flag('shot-delay') ?? 4000))
  }
}
