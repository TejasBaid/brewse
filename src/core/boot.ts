import type { Rpc } from '../shared/rpc'
import { BrowserHost } from './browser/host'
import { Engine } from './engine'
import { Jev } from './jev/client'
import { Trust } from './jev/trust'
import { startMcpServer } from './mcp'
import { Routines } from './routines'
import { Store } from './store'
import { Tasks } from './tasks'
import { buildTools } from './tools'

export async function boot(main: Rpc): Promise<void> {
  const info = await main.call<{ userData: string; headless: boolean; version: string; workRoot: string; keepTasksDays?: number; keepHistoryDays?: number }>('app.info')
  const ui = (channel: string, data: unknown) => main.emit('ui', { channel, data })

  const store = new Store(info.userData)
  const jev = new Jev(process.env['JEV_API_KEY'])
  const trust = new Trust(store)
  const host = new BrowserHost(main)
  const engine = new Engine(host, store, jev, trust)
  const routines = new Routines(engine, store, (event) => ui('core:routine', event))
  const tools = buildTools(engine, routines)

  // History and address-bar suggestions.
  main.on('history.visit', ({ url, title }) => store.visit(url, title))
  main.on('history.title', ({ url, title }) => store.retitle(url, title))
  main.on('history.favicon', ({ url, favicon }) => store.setFavicon(url, favicon))
  main.handle('history.list', (opts) => store.historyList(opts ?? {}))
  main.handle('history.forget', ({ url }) => store.forgetPage(url))
  main.handle('history.clear', ({ since }) => store.clearHistory(since ?? 0))
  main.handle('history.import', ({ items }) => store.importHistory(items ?? []))
  main.handle('history.favicon', ({ url }) => store.faviconFor(url) ?? null)

  // Bookmarks.
  main.handle('bookmarks.list', () => store.bookmarks())
  main.handle('bookmarks.add', ({ url, title, folder }) => store.addBookmark(url, title ?? '', folder ?? ''))
  main.handle('bookmarks.addMany', ({ items }) => store.addBookmarks(items ?? []))
  main.handle('bookmarks.update', ({ id, title, folder }) => store.updateBookmark(id, { title, folder }))
  main.handle('bookmarks.remove', ({ id, url }) => (id ? store.removeBookmark(id) : store.removeBookmarkByUrl(url)))
  main.handle('bookmarks.has', ({ url }) => store.isBookmarked(url))

  // A key set in Settings reaches the agent without restarting it: Claude Code is started with the environment as it is at each request.
  main.handle('keys.update', (keys: Record<string, string>) => {
    for (const [name, value] of Object.entries(keys ?? {})) {
      if (!['ANTHROPIC_API_KEY', 'JEV_API_KEY'].includes(name)) continue
      if (value) process.env[name] = value
      else delete process.env[name]
      if (name === 'JEV_API_KEY') jev.setKey(value)
    }
  })
  main.handle('omnibox.query', ({ q, limit }) => store.suggest(q, limit))
  main.handle('history.recent', ({ limit }) => store.recent(limit))

  // Settings the UI can read and change.
  main.handle('settings.get', ({ key, fallback }) => store.get(key, fallback))
  main.handle('settings.set', ({ key, value }) => store.set(key, value))
  main.handle('trust.summary', () => ({ rows: trust.summary(), jev: { available: jev.available, calls: jev.calls, cost: jev.cost, avgMs: jev.calls ? Math.round(jev.totalMs / jev.calls) : 0 } }))
  main.handle('routines.list', () => routines.list())

  // Every task is kept, so it can be found again after it is closed, and after Brewse is.
  const tasks = new Tasks(store.db)
  main.handle('tasks.list', () => tasks.list())
  main.handle('tasks.get', ({ id }) => tasks.get(id) ?? null)
  main.handle('tasks.remove', ({ id }) => tasks.remove(id))
  main.handle('tasks.clear', () => tasks.clear())
  main.handle('tasks.setPages', ({ id, pages }) => tasks.setPages(id, pages ?? []))
  // How long things are kept, as set in Settings: applied now and once a day.
  let retention = { keepTasksDays: info.keepTasksDays ?? 0, keepHistoryDays: info.keepHistoryDays ?? 0 }
  const expire = () => {
    tasks.expire(retention.keepTasksDays)
    store.expireHistory(retention.keepHistoryDays)
  }
  main.handle('data.retention', (r) => {
    retention = { ...retention, ...r }
    expire()
  })
  expire()
  setInterval(expire, 86_400_000)
  // The window's own test plays a task's events back without calling a model; this is how they reach the record.
  main.handle('tasks.record', (e) => tasks.record(e))
  // And this lets it check the file rules without a task having to try each case.
  main.handle('files.judge', async ({ read, write }: { read: string[]; write: string[] }) => {
    const { judgeRead, judgeWrite } = await import('./files')
    const policy = { workDir: `${info.workRoot}/Example task`, agentDir: `${info.userData}/agent` }
    return { read: read.map((p) => judgeRead(p, policy).verdict), write: write.map((p) => judgeWrite(p, policy, new Set()).verdict) }
  })

  main.on('tab.adopted', ({ id }) => engine.adopted(id))

  const { startAgent } = await import('./agent/driver')
  startAgent({ main, engine, tools, tasks, workRoot: info.workRoot, ui })

  const port = await startMcpServer(engine, tools, info.version)
  routines.startScheduler()
  main.emit('ready')
  console.log(`[brewse-core] up (v${info.version}${info.headless ? ', headless' : ''}); MCP at http://127.0.0.1:${port}/mcp; Jev ${jev.available ? 'ready' : 'not configured'}`)
}
