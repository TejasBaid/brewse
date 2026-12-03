import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Bookmark, HistoryEntry, Suggestion } from '../shared/protocol'

/**
 * The database's shape, one step per version. A step runs once, in order, and the
 * version reached is kept in the file (PRAGMA user_version), so an older profile is
 * brought up to date on launch and a step is never run twice. Never change a step
 * that has shipped; add a new one.
 */
const MIGRATIONS: string[] = [
  // 1: the tables Brewse started with.
  `CREATE TABLE IF NOT EXISTS history (url TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', visits INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS scorecard (
     site TEXT NOT NULL, kind TEXT NOT NULL,
     shadow_n INTEGER NOT NULL DEFAULT 0, shadow_miss INTEGER NOT NULL DEFAULT 0,
     auto_n INTEGER NOT NULL DEFAULT 0, auto_fail INTEGER NOT NULL DEFAULT 0,
     llr REAL NOT NULL DEFAULT 0, granted INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (site, kind));
   CREATE TABLE IF NOT EXISTS jev_log (
     id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, site TEXT, kind TEXT, phase TEXT,
     options INTEGER, accepted INTEGER, margin REAL, agreement REAL, p_none REAL, p_present REAL,
     ms INTEGER, outcome TEXT);
   CREATE TABLE IF NOT EXISTS routines (
     name TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '', profile TEXT NOT NULL DEFAULT 'default',
     steps TEXT NOT NULL, params TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL,
     runs INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, last_run INTEGER,
     every_minutes INTEGER, next_run INTEGER, last_result TEXT, last_hash TEXT);
   CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS tasks (
     id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL,
     created INTEGER NOT NULL, at INTEGER NOT NULL, headline TEXT NOT NULL DEFAULT '',
     steps INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0,
     page_url TEXT, claude_session TEXT, items TEXT NOT NULL DEFAULT '[]', workers TEXT NOT NULL DEFAULT '[]');`,
  // 2: favicons in history, bookmarks, and the pages a task had open when it was put away.
  `ALTER TABLE history ADD COLUMN favicon TEXT;
   CREATE INDEX IF NOT EXISTS history_last ON history (last);
   CREATE TABLE IF NOT EXISTS bookmarks (id INTEGER PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', folder TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
   CREATE UNIQUE INDEX IF NOT EXISTS bookmarks_url ON bookmarks (url, folder);
   ALTER TABLE tasks ADD COLUMN pages TEXT NOT NULL DEFAULT '[]';`,
]

export function migrate(db: DatabaseSync): void {
  const at = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  for (let v = at; v < MIGRATIONS.length; v++) {
    // Each step and its version number are written together, or not at all.
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[v])
      db.exec(`PRAGMA user_version = ${v + 1}`)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw new Error(`database upgrade to version ${v + 1} failed: ${(e as Error).message}`)
    }
  }
}

/** Local SQLite storage: history, the Jev scorecard and log, saved routines and settings. */
export class Store {
  readonly db: DatabaseSync
  private history: { url: string; title: string; visits: number; last: number; favicon?: string | null }[] = []

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true })
    this.db = new DatabaseSync(join(dir, 'brewse.db'))
    this.db.exec('PRAGMA journal_mode = WAL;')
    migrate(this.db)
    this.loadHistory()
  }

  private loadHistory(): void {
    this.history = this.db.prepare('SELECT url, title, visits, last, favicon FROM history ORDER BY last DESC LIMIT 8000').all() as never
  }

  // ---- settings ----------------------------------------------------------------

  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    if (!row) return fallback
    try {
      return JSON.parse(row.value) as T
    } catch {
      return fallback
    }
  }

  set(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }

  // ---- history and address-bar suggestions -----------------------------------------

  visit(url: string, title: string): void {
    if (!/^https?:/.test(url)) return
    const now = Date.now()
    this.db
      .prepare('INSERT INTO history (url, title, visits, last) VALUES (?, ?, 1, ?) ON CONFLICT(url) DO UPDATE SET visits = visits + 1, last = excluded.last, title = CASE WHEN excluded.title != \'\' THEN excluded.title ELSE title END')
      .run(url, title ?? '', now)
    const existing = this.history.find((h) => h.url === url)
    if (existing) {
      existing.visits++
      existing.last = now
      if (title) existing.title = title
    } else {
      this.history.unshift({ url, title: title ?? '', visits: 1, last: now })
    }
  }

  retitle(url: string, title: string): void {
    if (!title) return
    this.db.prepare('UPDATE history SET title = ? WHERE url = ?').run(title, url)
    const existing = this.history.find((h) => h.url === url)
    if (existing) existing.title = title
  }

  setFavicon(url: string, favicon: string): void {
    // Only an icon on the web or an inline image; nothing that could point at a file.
    if (!/^(https?:|data:image\/)/.test(favicon) || favicon.length > 20_000) return
    this.db.prepare('UPDATE history SET favicon = ? WHERE url = ?').run(favicon, url)
    const existing = this.history.find((h) => h.url === url)
    if (existing) existing.favicon = favicon
  }

  /** The icon last seen for a site, from any of its pages. */
  faviconFor(url: string): string | undefined {
    const site = siteOf(url)
    return (this.history.find((h) => h.url === url && h.favicon) ?? this.history.find((h) => h.favicon && siteOf(h.url) === site))?.favicon ?? undefined
  }

  /** History for the History page: newest first, optionally matching words, a page at a time. */
  historyList(opts: { q?: string; before?: number; limit?: number } = {}): (HistoryEntry & { favicon?: string })[] {
    const limit = Math.min(500, opts.limit ?? 200)
    const words = (opts.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    let sql = 'SELECT url, title, visits, last, favicon FROM history WHERE last < ?'
    const args: (string | number)[] = [opts.before ?? Number.MAX_SAFE_INTEGER]
    for (const w of words) {
      sql += ' AND (lower(url) LIKE ? OR lower(title) LIKE ?)'
      args.push(`%${w}%`, `%${w}%`)
    }
    sql += ' ORDER BY last DESC LIMIT ?'
    args.push(limit)
    return (this.db.prepare(sql).all(...args) as unknown as (HistoryEntry & { favicon: string | null })[]).map((r) => ({ ...r, favicon: r.favicon ?? undefined }))
  }

  forgetPage(url: string): void {
    this.db.prepare('DELETE FROM history WHERE url = ?').run(url)
    this.history = this.history.filter((h) => h.url !== url)
  }

  /** Forget history from a moment on (0 forgets all of it). */
  clearHistory(since = 0): void {
    this.db.prepare('DELETE FROM history WHERE last >= ?').run(since)
    this.loadHistory()
  }

  /** Forget history older than a number of days. */
  expireHistory(days: number): void {
    if (days <= 0) return
    this.db.prepare('DELETE FROM history WHERE last < ?').run(Date.now() - days * 86_400_000)
    this.loadHistory()
  }

  /** Visits brought over from another browser. A page already known keeps the higher count and the later visit. */
  importHistory(items: { url: string; title: string; visits: number; lastVisit: number }[]): number {
    const put = this.db.prepare(
      'INSERT INTO history (url, title, visits, last) VALUES (?, ?, ?, ?) ON CONFLICT(url) DO UPDATE SET visits = max(visits, excluded.visits), last = max(last, excluded.last), title = CASE WHEN title = \'\' THEN excluded.title ELSE title END',
    )
    let n = 0
    this.db.exec('BEGIN')
    try {
      for (const i of items) {
        if (!/^https?:/.test(i.url) || !Number.isFinite(i.lastVisit)) continue
        put.run(i.url, String(i.title ?? '').slice(0, 500), Math.max(1, Math.floor(i.visits || 1)), Math.floor(i.lastVisit))
        n++
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    this.loadHistory()
    return n
  }

  // ---- bookmarks --------------------------------------------------------------------

  bookmarks(): Bookmark[] {
    return this.db.prepare('SELECT id, url, title, folder, created FROM bookmarks ORDER BY folder, created DESC').all() as unknown as Bookmark[]
  }

  isBookmarked(url: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM bookmarks WHERE url = ? LIMIT 1').get(url)
  }

  addBookmark(url: string, title: string, folder = ''): void {
    if (!/^https?:/.test(url)) return
    this.db.prepare('INSERT INTO bookmarks (url, title, folder, created) VALUES (?, ?, ?, ?) ON CONFLICT(url, folder) DO UPDATE SET title = excluded.title').run(url, title.slice(0, 500), folder.slice(0, 200), Date.now())
  }

  addBookmarks(items: { url: string; title: string; folder?: string }[]): number {
    let n = 0
    this.db.exec('BEGIN')
    try {
      for (const i of items) {
        if (!/^https?:/.test(i.url)) continue
        this.db.prepare('INSERT OR IGNORE INTO bookmarks (url, title, folder, created) VALUES (?, ?, ?, ?)').run(i.url, String(i.title ?? '').slice(0, 500), String(i.folder ?? '').slice(0, 200), Date.now())
        n++
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return n
  }

  updateBookmark(id: number, patch: { title?: string; folder?: string }): void {
    if (patch.title !== undefined) this.db.prepare('UPDATE bookmarks SET title = ? WHERE id = ?').run(patch.title.slice(0, 500), id)
    if (patch.folder !== undefined) this.db.prepare('UPDATE bookmarks SET folder = ? WHERE id = ?').run(patch.folder.slice(0, 200), id)
  }

  removeBookmark(id: number): void {
    this.db.prepare('DELETE FROM bookmarks WHERE id = ?').run(id)
  }

  removeBookmarkByUrl(url: string): void {
    this.db.prepare('DELETE FROM bookmarks WHERE url = ?').run(url)
  }

  /** Pages worth offering on a new tab: visited often and lately, at most two from one site, no search results. */
  recent(limit = 6): Suggestion[] {
    const now = Date.now()
    const ranked = this.history
      .filter((h) => h.title && !/[?&](q|query|search)=/.test(h.url))
      .map((h) => ({ h, score: Math.min(4, Math.log2(1 + h.visits)) + Math.max(0, 3 - (now - h.last) / 86_400_000 / 5) }))
      .sort((a, b) => b.score - a.score)
    const perSite = new Map<string, number>()
    const out: Suggestion[] = []
    for (const { h } of ranked) {
      const site = siteOf(h.url)
      const seen = perSite.get(site) ?? 0
      if (seen >= 2) continue
      perSite.set(site, seen + 1)
      out.push({ kind: 'history', title: h.title, url: h.url, favicon: h.favicon ?? this.faviconFor(h.url) })
      if (out.length >= limit) break
    }
    return out
  }

  /** In-memory match over history: every typed word must appear in the URL or title. */
  suggest(q: string, limit = 5): Suggestion[] {
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean)
    if (!tokens.length) return []
    const now = Date.now()
    const scored: { score: number; h: { url: string; title: string; visits: number; last: number } }[] = []
    for (const h of this.history) {
      const url = h.url.toLowerCase()
      const title = h.title.toLowerCase()
      let score = 0
      let all = true
      for (const t of tokens) {
        const host = url.replace(/^https?:\/\/(www\.)?/, '')
        if (host.startsWith(t)) score += 6
        else if (url.includes(t)) score += 2
        else if (title.includes(t)) score += 1.5
        else {
          all = false
          break
        }
      }
      if (!all) continue
      const ageDays = (now - h.last) / 86_400_000
      score += Math.min(4, Math.log2(1 + h.visits)) + Math.max(0, 2 - ageDays / 7)
      // Prefer the site's front page over deep links for a short query.
      score -= Math.min(2, (h.url.split('/').length - 3) * 0.4)
      scored.push({ score, h })
    }
    // A bookmarked page is one the user chose to keep: it ranks above pages merely visited.
    const marked = new Set((this.db.prepare('SELECT url FROM bookmarks').all() as { url: string }[]).map((r) => r.url))
    for (const s of scored) if (marked.has(s.h.url)) s.score += 3
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit).map(({ h }) => ({ kind: 'history', title: h.title || h.url, url: h.url, detail: marked.has(h.url) ? 'Bookmark' : undefined }))
  }
}

export function siteOf(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    const parts = host.split('.')
    // Registrable domain, near enough for bucketing: last two labels, or three for co.uk-style suffixes.
    if (parts.length > 2 && parts[parts.length - 2].length <= 3 && parts[parts.length - 1].length === 2) return parts.slice(-3).join('.')
    return parts.slice(-2).join('.')
  } catch {
    return ''
  }
}
