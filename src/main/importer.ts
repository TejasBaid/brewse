import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type SourceId = 'chrome' | 'arc' | 'brave' | 'edge' | 'vivaldi' | 'chromium' | 'safari'

export interface ImportSource {
  id: SourceId
  name: string
  available: boolean
  /** Chromium-family profile folders found, e.g. ['Default', 'Profile 1'] */
  profiles: string[]
}

export interface ImportedBookmark {
  title: string
  url: string
  folder?: string
}

export interface ImportedVisit {
  url: string
  title: string
  visits: number
  /** ms since epoch */
  lastVisit: number
}

export interface ImportedLogin {
  origin: string
  username: string
  password: string
}

type ImportResult = { bookmarks: ImportedBookmark[]; history: ImportedVisit[]; warnings: string[] }

const CHROMIUM_DIRS: Record<Exclude<SourceId, 'safari'>, { name: string; dir: string }> = {
  chrome: { name: 'Google Chrome', dir: 'Google/Chrome' },
  arc: { name: 'Arc', dir: 'Arc/User Data' },
  brave: { name: 'Brave', dir: 'BraveSoftware/Brave-Browser' },
  edge: { name: 'Microsoft Edge', dir: 'Microsoft Edge' },
  vivaldi: { name: 'Vivaldi', dir: 'Vivaldi' },
  chromium: { name: 'Chromium', dir: 'Chromium' },
}

const HISTORY_LIMIT = 5000
const FDA_WARNING = "Safari's data needs Full Disk Access: System Settings → Privacy & Security → Full Disk Access → Brewse"
// Chromium stores times as microseconds since 1601-01-01; this is the gap to 1970 in ms.
const WINDOWS_EPOCH_OFFSET_MS = 11644473600000
// Safari (Core Data) stores seconds since 2001-01-01; this is the gap to 1970 in seconds.
const MAC_EPOCH_OFFSET_S = 978307200

const isHttp = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\//i.test(url)
const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isPermission = (err: unknown): boolean => errCode(err) === 'EPERM' || errCode(err) === 'EACCES'

function chromiumRoot(id: Exclude<SourceId, 'safari'>, home: string): string {
  return join(home, 'Library/Application Support', CHROMIUM_DIRS[id].dir)
}

/** Profile folders hold a Bookmarks or History file; Default first, then Profile N in numeric order. */
function chromiumProfiles(root: string): string[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  const found = names.filter((name) => {
    if (name === 'System Profile' || name === 'Guest Profile') return false
    try {
      if (!statSync(join(root, name)).isDirectory()) return false
    } catch {
      return false
    }
    return existsSync(join(root, name, 'Bookmarks')) || existsSync(join(root, name, 'History'))
  })
  const rank = (name: string) => (name === 'Default' ? -1 : Number(/^Profile (\d+)$/.exec(name)?.[1] ?? Number.MAX_SAFE_INTEGER))
  return found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}

export function listImportSources(home: string = homedir()): ImportSource[] {
  const sources: ImportSource[] = (Object.keys(CHROMIUM_DIRS) as Exclude<SourceId, 'safari'>[]).map((id) => {
    const profiles = chromiumProfiles(chromiumRoot(id, home))
    return { id, name: CHROMIUM_DIRS[id].name, available: profiles.length > 0, profiles }
  })
  sources.push({ id: 'safari', name: 'Safari', available: existsSync(join(home, 'Library/Safari')), profiles: [] })
  return sources
}

export async function importFrom(id: SourceId, what: { bookmarks: boolean; history: boolean; profile?: string }, home: string = homedir()): Promise<ImportResult> {
  return id === 'safari' ? importSafari(what, home) : importChromium(id, what, home)
}

// ---- Chromium family -----------------------------------------------------------

async function importChromium(id: Exclude<SourceId, 'safari'>, what: { bookmarks: boolean; history: boolean; profile?: string }, home: string): Promise<ImportResult> {
  const result: ImportResult = { bookmarks: [], history: [], warnings: [] }
  const name = CHROMIUM_DIRS[id].name
  const root = chromiumRoot(id, home)
  const profiles = chromiumProfiles(root)
  if (!profiles.length) {
    result.warnings.push(`No ${name} profile found.`)
    return result
  }
  let profile = profiles.includes('Default') ? 'Default' : profiles[0]
  if (what.profile) {
    if (profiles.includes(what.profile)) profile = what.profile
    else result.warnings.push(`${name} has no profile "${what.profile}"; using "${profile}".`)
  }
  const dir = join(root, profile)
  if (what.bookmarks) {
    try {
      result.bookmarks = parseChromiumBookmarks(await readFile(join(dir, 'Bookmarks'), 'utf8'))
    } catch (err) {
      result.warnings.push(errCode(err) === 'ENOENT' ? `${name} has no bookmarks in "${profile}".` : `Couldn't read ${name} bookmarks: ${errText(err)}`)
    }
  }
  if (what.history) {
    try {
      // Chromium stores microseconds since 1601, which overflow JS's safe integers, so the conversion to ms happens inside SQLite.
      const sql = `SELECT url, title, visit_count AS visits, (last_visit_time / 1000 - ${WINDOWS_EPOCH_OFFSET_MS}) AS lastVisit FROM urls
        WHERE (url LIKE 'http://%' OR url LIKE 'https://%') AND last_visit_time > 0 ORDER BY last_visit_time DESC LIMIT ${HISTORY_LIMIT}`
      result.history = await queryCopy(join(dir, 'History'), sql)
    } catch (err) {
      result.warnings.push(errCode(err) === 'ENOENT' ? `${name} has no history in "${profile}".` : `Couldn't read ${name} history: ${errText(err)}`)
    }
  }
  return result
}

interface ChromiumNode {
  type?: string
  name?: string
  url?: string
  children?: ChromiumNode[]
}

function parseChromiumBookmarks(json: string): ImportedBookmark[] {
  const roots = (JSON.parse(json) as { roots?: Record<string, ChromiumNode> }).roots ?? {}
  const out: ImportedBookmark[] = []
  const walk = (node: ChromiumNode, path: string[]) => {
    if (node.type === 'url') {
      if (isHttp(node.url)) out.push({ title: node.name || node.url, url: node.url, ...(path.length ? { folder: path.join('/') } : {}) })
    } else if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, child.type === 'folder' ? [...path, child.name || 'Untitled'] : path)
    }
  }
  for (const key of ['bookmark_bar', 'other', 'synced']) {
    const root = roots[key]
    if (root) walk(root, root.name ? [root.name] : [])
  }
  return out
}

/**
 * The browser keeps its database locked (and recent writes in the -wal file) while it runs,
 * so read a private copy and throw it away afterwards.
 */
async function queryCopy<T>(file: string, sql: string): Promise<T[]> {
  const dir = await mkdtemp(join(tmpdir(), 'brewse-import-'))
  try {
    const copy = join(dir, 'db.sqlite')
    await copyFile(file, copy)
    for (const suffix of ['-wal', '-shm']) {
      try {
        await copyFile(file + suffix, copy + suffix)
      } catch (err) {
        if (errCode(err) !== 'ENOENT') throw err
      }
    }
    const db = new DatabaseSync(copy, { readOnly: true })
    try {
      return db.prepare(sql).all() as T[]
    } finally {
      db.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- Safari --------------------------------------------------------------------

async function importSafari(what: { bookmarks: boolean; history: boolean }, home: string): Promise<ImportResult> {
  const result: ImportResult = { bookmarks: [], history: [], warnings: [] }
  const dir = join(home, 'Library/Safari')
  let needsAccess = false
  if (what.bookmarks) {
    const file = join(dir, 'Bookmarks.plist')
    try {
      // Reading it ourselves first turns a missing Full Disk Access grant into a clean EPERM rather than a plutil error string.
      await readFile(file)
      result.bookmarks = parseSafariBookmarks(await plistToJson(file))
    } catch (err) {
      if (isPermission(err)) needsAccess = true
      else result.warnings.push(errCode(err) === 'ENOENT' ? 'Safari has no bookmarks file.' : `Couldn't read Safari bookmarks: ${errText(err)}`)
    }
  }
  if (what.history) {
    try {
      // Each item's title lives on its visits; SQLite's bare-column rule takes it from the row holding MAX(visit_time).
      const sql = `SELECT i.url AS url, v.title AS title, i.visit_count AS visits, MAX(v.visit_time) AS t FROM history_items i
        JOIN history_visits v ON v.history_item = i.id WHERE i.url LIKE 'http://%' OR i.url LIKE 'https://%' GROUP BY i.id ORDER BY t DESC LIMIT ${HISTORY_LIMIT}`
      const rows = await queryCopy<{ url: string; title: string | null; visits: number; t: number }>(join(dir, 'History.db'), sql)
      result.history = rows.map((r) => ({ url: r.url, title: r.title ?? '', visits: r.visits, lastVisit: Math.round((r.t + MAC_EPOCH_OFFSET_S) * 1000) }))
    } catch (err) {
      if (isPermission(err)) needsAccess = true
      else result.warnings.push(errCode(err) === 'ENOENT' ? 'Safari has no history database.' : `Couldn't read Safari history: ${errText(err)}`)
    }
  }
  if (needsAccess) result.warnings.push(FDA_WARNING)
  return result
}

function plistToJson(file: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr.trim() || err.message))
      try {
        resolve(JSON.parse(stdout))
      } catch (parseErr) {
        reject(parseErr)
      }
    })
  })
}

interface SafariNode {
  WebBookmarkType?: string
  Title?: string
  URLString?: string
  URIDictionary?: { title?: string }
  Children?: SafariNode[]
}

/** Safari's top-level folders have internal names; show the ones users know. */
const SAFARI_FOLDER_NAMES: Record<string, string> = { BookmarksBar: 'Favorites', BookmarksMenu: 'Bookmarks Menu', 'com.apple.ReadingList': 'Reading List' }

function parseSafariBookmarks(plist: unknown): ImportedBookmark[] {
  const out: ImportedBookmark[] = []
  const walk = (node: SafariNode, path: string[]) => {
    if (node.WebBookmarkType === 'WebBookmarkTypeLeaf') {
      if (isHttp(node.URLString)) out.push({ title: node.URIDictionary?.title || node.URLString, url: node.URLString, ...(path.length ? { folder: path.join('/') } : {}) })
    } else if (Array.isArray(node.Children)) {
      for (const child of node.Children) {
        const title = child.Title ? (SAFARI_FOLDER_NAMES[child.Title] ?? child.Title) : 'Untitled'
        walk(child, child.WebBookmarkType === 'WebBookmarkTypeList' ? [...path, title] : path)
      }
    }
  }
  walk(plist as SafariNode, [])
  return out
}

// ---- Password CSV --------------------------------------------------------------

/**
 * Chrome / Edge / Safari / 1Password / Bitwarden CSV exports: detect the columns by header name (url|origin|website|login_uri, username|login_username,
 * password|login_password). Handles quoted fields with commas, quotes and newlines. Returns origins normalised to scheme://host[:port]. Skips rows
 * without a usable URL or password.
 */
export function parsePasswordCsv(text: string): ImportedLogin[] {
  const rows = parseCsv(text.replace(/^﻿/, ''))
  const header = rows.shift()?.map((h) => h.trim().toLowerCase()) ?? []
  const column = (names: string[]) => names.map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1
  const urlCol = column(['url', 'login_uri', 'website', 'origin'])
  const userCol = column(['username', 'login_username'])
  const passCol = column(['password', 'login_password'])
  if (urlCol < 0 || passCol < 0) return []
  const out: ImportedLogin[] = []
  for (const row of rows) {
    const password = row[passCol] ?? ''
    const origin = normaliseOrigin(row[urlCol] ?? '')
    if (!origin || !password) continue
    out.push({ origin, username: userCol >= 0 ? (row[userCol] ?? '').trim() : '', password })
  }
  return out
}

/** Bitwarden can list several URIs in one cell; the first web one wins. Bare hosts are assumed to be https. */
function normaliseOrigin(raw: string): string | null {
  for (let candidate of raw.split(/[\s,]+/)) {
    if (!candidate) continue
    if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `https://${candidate}`
    try {
      const url = new URL(candidate)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return url.origin
    } catch {
      // not a URL; try the next one
    }
  }
  return null
}

/** RFC 4180: fields may be quoted, with "" for a literal quote; quoted fields may contain commas and newlines. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch !== '"') field += ch
      else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
      field = ''
    } else field += ch
  }
  row.push(field)
  if (row.length > 1 || row[0] !== '') rows.push(row)
  return rows
}
