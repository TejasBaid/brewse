import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Session } from 'electron'

const run = promisify(execFile)

export interface ExtensionInfo {
  id: string
  name: string
  version: string
  path: string
  source: 'webstore' | 'unpacked'
  enabled: boolean
  /** Manifest permissions/features Electron does not support that this extension asks for, e.g. 'action popup', 'chrome.tabs' — shown to the user as a warning. */
  limits: string[]
}

interface Manifest {
  name?: string
  version?: string
  default_locale?: string
  key?: string
  [k: string]: unknown
}

const ID_RE = /^[a-p]{32}$/
const STORE_HOSTS = new Set(['chromewebstore.google.com', 'chrome.google.com'])
const MAX_CRX_BYTES = 200 * 1024 * 1024

/**
 * Permissions Electron implements (https://www.electronjs.org/docs/latest/api/extensions). Anything else an
 * extension asks for loads but its chrome.* namespace is missing, so the feature behind it silently fails.
 */
const SUPPORTED_PERMISSIONS = new Set(['storage', 'unlimitedStorage', 'scripting', 'webRequest', 'webRequestBlocking', 'management', 'system.storage', 'background'])

/** Human names for the unsupported permissions users are most likely to meet; the rest are shown as chrome.<name>. */
const PERMISSION_NAMES: Record<string, string> = {
  tabs: 'chrome.tabs (only partly supported)',
  activeTab: 'activeTab (no toolbar button to grant it)',
  declarativeNetRequest: 'declarativeNetRequest (rule-based blocking)',
  declarativeNetRequestWithHostAccess: 'declarativeNetRequest (rule-based blocking)',
  declarativeNetRequestFeedback: 'declarativeNetRequest (rule-based blocking)',
  identity: 'sign-in (chrome.identity)',
  'identity.email': 'sign-in (chrome.identity)',
  nativeMessaging: 'native app messaging',
  contextMenus: 'right-click menu items',
  menus: 'right-click menu items',
  notifications: 'notifications',
  alarms: 'timers (chrome.alarms)',
  cookies: 'chrome.cookies',
  downloads: 'downloads',
  history: 'history',
  bookmarks: 'bookmarks',
  topSites: 'top sites',
  sessions: 'recently closed tabs',
  tabGroups: 'tab groups',
  webNavigation: 'chrome.webNavigation',
  proxy: 'proxy settings',
  privacy: 'privacy settings',
  offscreen: 'offscreen documents',
  sidePanel: 'side panel',
  debugger: 'chrome.debugger',
  clipboardRead: 'clipboard access',
  clipboardWrite: 'clipboard access',
  idle: 'idle detection',
  tts: 'text to speech',
  contentSettings: 'site settings',
  browsingData: 'clearing browsing data',
  tabCapture: 'tab capture',
  desktopCapture: 'screen capture',
  pageCapture: 'saving pages',
  userScripts: 'user scripts',
  i18n: 'chrome.i18n',
}

/**
 * Installs Chrome extensions (from the Web Store or a local folder), remembers them in dataDir/extensions.json
 * and loads them into sessions with Electron's built-in extension support. Electron forgets loaded extensions
 * on exit, so every persistent session must be given them again via loadInto at creation.
 */
export class Extensions {
  private readonly dataDir: string
  private readonly file: string
  private records: ExtensionInfo[] = []

  constructor(dataDir: string) {
    this.dataDir = dataDir
    this.file = join(dataDir, 'extensions.json')
    mkdirSync(dataDir, { recursive: true })
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown
      if (Array.isArray(parsed)) this.records = parsed.filter((r): r is ExtensionInfo => !!r && typeof r.id === 'string' && typeof r.path === 'string')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[brewse] extensions list unreadable, starting empty:', (e as Error).message)
    }
  }

  // ---- queries ---------------------------------------------------------------

  list(): ExtensionInfo[] {
    return this.records.map((r) => ({ ...r, limits: [...r.limits] }))
  }

  // ---- loading ---------------------------------------------------------------

  async loadInto(ses: Session): Promise<void> {
    if (!ses.isPersistent()) return
    const errors: string[] = []
    for (const r of this.records) {
      if (!r.enabled) continue
      try {
        await loadOne(ses, r.path)
      } catch (e) {
        errors.push(`${r.name} (${r.id}): ${(e as Error).message}`)
      }
    }
    if (errors.length) console.error(`[brewse] ${errors.length} extension(s) failed to load:\n  ${errors.join('\n  ')}`)
  }

  // ---- installing ------------------------------------------------------------

  async installFromWebStore(input: string, sessions: Session[]): Promise<ExtensionInfo> {
    const id = parseStoreId(input)
    const staging = await mkdtemp(join(this.dataDir, '.staging-'))
    try {
      const crx = await downloadCrx(id)
      const { zip, publicKey } = splitCrx(crx, id)
      const zipPath = join(staging, 'ext.zip')
      const unpacked = join(staging, 'unpacked')
      await writeFile(zipPath, zip)
      await unzip(zipPath, unpacked)
      await rm(zipPath, { force: true })
      await stripReserved(unpacked)
      const manifest = await readManifest(unpacked)
      // Without the store's public key Electron would derive the id from the folder path, so the id (and the
      // extension's storage) would change on every update. Writing the key in pins it to the store id.
      if (publicKey && !manifest.key) {
        manifest.key = publicKey.toString('base64')
        await writeFile(join(unpacked, 'manifest.json'), JSON.stringify(manifest, null, 2))
      }
      const version = safeSegment(String(manifest.version ?? '0'))
      const dest = join(this.dataDir, id, version)
      const old = this.records.find((r) => r.id === id)
      // Unload first: the old copy may live at dest (reinstalling the same version) and is about to be replaced.
      for (const ses of sessions) unloadOne(ses, id, old?.path)
      await rm(dest, { recursive: true, force: true })
      mkdirSync(join(this.dataDir, id), { recursive: true })
      await rename(unpacked, dest)
      const info: ExtensionInfo = { id, name: await displayName(dest, manifest), version: String(manifest.version ?? ''), path: dest, source: 'webstore', enabled: true, limits: limitsOf(manifest) }
      try {
        await this.loadEverywhere(info, sessions)
      } catch (e) {
        await rm(dest, { recursive: true, force: true })
        if (old?.enabled && old.path !== dest) for (const ses of sessions) await loadOne(ses, old.path).catch(() => {})
        throw e
      }
      this.upsert(info)
      await this.save()
      if (old && old.path !== dest) await rm(old.path, { recursive: true, force: true })
      return { ...info }
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  async loadUnpacked(path: string, sessions: Session[]): Promise<ExtensionInfo> {
    if (!isAbsolute(path)) path = resolve(path)
    const dir = await realpath(path)
    if (!(await stat(dir)).isDirectory()) throw new Error(`${path} is not a folder`)
    const manifest = await readManifest(dir)
    const info: ExtensionInfo = {
      id: idFor(dir, manifest),
      name: await displayName(dir, manifest),
      version: String(manifest.version ?? ''),
      path: dir,
      source: 'unpacked',
      enabled: true,
      limits: limitsOf(manifest),
    }
    // Re-adding the same extension from another folder: drop the old copy, or Electron refuses the duplicate id.
    const prev = this.records.find((r) => r.id === info.id)
    if (prev && prev.path !== dir) for (const ses of sessions) unloadOne(ses, prev.id, prev.path)
    // Electron's own id wins if it disagrees with ours, since that is what chrome.runtime.id will report.
    const loadedId = await this.loadEverywhere(info, sessions)
    if (loadedId) info.id = loadedId
    this.upsert(info)
    await this.save()
    return { ...info }
  }

  // ---- managing --------------------------------------------------------------

  async setEnabled(id: string, enabled: boolean, sessions: Session[]): Promise<void> {
    const r = this.records.find((x) => x.id === id)
    if (!r) throw new Error(`no extension ${id}`)
    if (enabled) await this.loadEverywhere(r, sessions)
    else for (const ses of sessions) unloadOne(ses, id, r.path)
    r.enabled = enabled
    await this.save()
  }

  async remove(id: string, sessions: Session[]): Promise<void> {
    const r = this.records.find((x) => x.id === id)
    if (!r) return
    for (const ses of sessions) unloadOne(ses, id, r.path)
    this.records = this.records.filter((x) => x !== r)
    await this.save()
    // Only delete what we downloaded; an unpacked extension is the user's own folder.
    if (r.source === 'webstore' && ID_RE.test(r.id)) await rm(join(this.dataDir, r.id), { recursive: true, force: true })
  }

  // ---- internals -------------------------------------------------------------

  /** Load into every persistent session, all or nothing: on failure the ones that succeeded are unloaded again. Returns Electron's id. */
  private async loadEverywhere(info: ExtensionInfo, sessions: Session[]): Promise<string | undefined> {
    const done: Session[] = []
    let id: string | undefined
    try {
      for (const ses of sessions) {
        if (!ses.isPersistent()) continue
        id = await loadOne(ses, info.path)
        done.push(ses)
      }
    } catch (e) {
      for (const ses of done) if (id) unloadOne(ses, id, info.path)
      throw new Error(`could not load ${info.name}: ${(e as Error).message}`)
    }
    return id
  }

  private upsert(info: ExtensionInfo): void {
    const i = this.records.findIndex((r) => r.id === info.id)
    if (i >= 0) this.records[i] = info
    else this.records.push(info)
  }

  private async save(): Promise<void> {
    const tmp = `${this.file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(this.records, null, 2))
    await rename(tmp, this.file)
  }
}

// ---- sessions ------------------------------------------------------------------

/** Loads an extension folder, skipping the work if a copy from the same folder is already in the session. */
async function loadOne(ses: Session, path: string): Promise<string> {
  const existing = ses.extensions.getAllExtensions().find((e) => e.path === path)
  if (existing) return existing.id
  const ext = await ses.extensions.loadExtension(path, { allowFileAccess: false })
  return ext.id
}

/** Unloads by id, or by folder in case Electron derived a different id than the one we recorded. */
function unloadOne(ses: Session, id: string, path?: string): void {
  for (const e of ses.extensions.getAllExtensions()) if (e.id === id || (path && e.path === path)) ses.extensions.removeExtension(e.id)
}

// ---- web store -----------------------------------------------------------------

/** Accepts a bare id or a Web Store detail URL (new chromewebstore.google.com or old chrome.google.com/webstore form). */
function parseStoreId(input: string): string {
  const s = input.trim()
  if (ID_RE.test(s)) return s
  let url: URL
  try {
    url = new URL(s)
  } catch {
    throw new Error('Not a Chrome Web Store link or extension id')
  }
  if (!STORE_HOSTS.has(url.hostname)) throw new Error('Not a Chrome Web Store link')
  const id = url.pathname.split('/').find((seg) => ID_RE.test(seg))
  if (!id) throw new Error('No extension id in that Web Store link')
  return id
}

async function downloadCrx(id: string): Promise<Buffer> {
  const prodversion = process.versions.chrome ?? '130.0.0.0'
  const url = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${prodversion}&acceptformat=crx2,crx3&x=id%3D${id}%26uc`
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`Web Store download failed (HTTP ${res.status})`)
  const length = Number(res.headers.get('content-length') ?? 0)
  if (length > MAX_CRX_BYTES) throw new Error('Extension download is too large')
  const buf = Buffer.from(await res.arrayBuffer())
  // An unknown or delisted id comes back as an empty 204 or an HTML page rather than an error status.
  if (buf.length < 16 || buf.toString('latin1', 0, 4) !== 'Cr24') throw new Error('The Web Store did not return an extension for that id (it may be unlisted, removed or not public)')
  return buf
}

/** Strips the CRX2/CRX3 header, returning the inner ZIP and the public key that matches the store id, if found. */
function splitCrx(crx: Buffer, id: string): { zip: Buffer; publicKey: Buffer | null } {
  const version = crx.readUInt32LE(4)
  if (version === 2) {
    const keyLen = crx.readUInt32LE(8)
    const sigLen = crx.readUInt32LE(12)
    const key = crx.subarray(16, 16 + keyLen)
    return { zip: crx.subarray(16 + keyLen + sigLen), publicKey: idFromKey(key) === id ? key : null }
  }
  if (version === 3) {
    const headerLen = crx.readUInt32LE(8)
    const header = crx.subarray(12, 12 + headerLen)
    // The header is a CrxFileHeader protobuf; field 2 holds the RSA key proofs, each with the key in field 1.
    // There can be several (the store adds its own), so pick the one whose hash is the extension id.
    let publicKey: Buffer | null = null
    for (const proof of protoFields(header, 2)) {
      for (const key of protoFields(proof, 1)) if (idFromKey(key) === id) publicKey = key
    }
    return { zip: crx.subarray(12 + headerLen), publicKey }
  }
  throw new Error(`Unsupported CRX version ${version}`)
}

/** Yields the length-delimited values of one field number in a protobuf message, skipping everything else. */
function* protoFields(buf: Buffer, field: number): Generator<Buffer> {
  let i = 0
  const varint = (): number => {
    let n = 0
    let shift = 0
    for (;;) {
      if (i >= buf.length) throw new Error('Corrupt CRX header')
      const b = buf[i++]!
      n += (b & 0x7f) * 2 ** shift
      if (!(b & 0x80)) return n
      shift += 7
    }
  }
  while (i < buf.length) {
    const tag = varint()
    const wire = tag % 8
    if (wire === 0) varint()
    else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const len = varint()
      if (Math.floor(tag / 8) === field) yield buf.subarray(i, i + len)
      i += len
    } else throw new Error('Corrupt CRX header')
  }
}

// ---- files ---------------------------------------------------------------------

async function unzip(zip: string, dest: string): Promise<void> {
  mkdirSync(dest, { recursive: true })
  try {
    // unzip refuses entries that climb out of dest ("../"), which matters for a download we did not author.
    await run('/usr/bin/unzip', ['-q', '-o', zip, '-d', dest])
  } catch (e) {
    // unzip exits non-zero for mere warnings (e.g. stray bytes before the archive); the manifest decides.
    if (!existsSync(join(dest, 'manifest.json'))) throw new Error(`Could not unpack extension: ${(e as Error).message}`)
  }
  if (!existsSync(join(dest, 'manifest.json'))) throw new Error('Extension archive has no manifest.json')
}

/** Chrome reserves top-level names starting with '_' (except _locales); store CRXs ship _metadata, which Electron can reject. */
async function stripReserved(dir: string): Promise<void> {
  for (const name of await readdir(dir)) if (name.startsWith('_') && name !== '_locales') await rm(join(dir, name), { recursive: true, force: true })
}

async function readManifest(dir: string): Promise<Manifest> {
  const text = await readFile(join(dir, 'manifest.json'), 'utf8').catch(() => {
    throw new Error(`No manifest.json in ${dir}`)
  })
  try {
    const m = JSON.parse(text.replace(/^﻿/, '')) as unknown
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('not an object')
    return m as Manifest
  } catch (e) {
    throw new Error(`manifest.json is not valid JSON: ${(e as Error).message}`)
  }
}

/** Resolves a '__MSG_key__' name from the default locale (falling back to English), as Chrome would show it. */
async function displayName(dir: string, manifest: Manifest): Promise<string> {
  const raw = String(manifest.name ?? 'Untitled extension')
  const m = /^__MSG_(.+)__$/.exec(raw)
  if (!m) return raw
  const key = m[1]!.toLowerCase()
  for (const locale of [manifest.default_locale, 'en', 'en_US']) {
    if (!locale) continue
    try {
      const messages = JSON.parse((await readFile(join(dir, '_locales', safeSegment(locale), 'messages.json'), 'utf8')).replace(/^﻿/, '')) as Record<string, { message?: string }>
      const hit = Object.entries(messages).find(([k]) => k.toLowerCase() === key)?.[1]?.message
      if (hit) return hit
    } catch {
      // Missing or malformed locale file: try the next one.
    }
  }
  return raw
}

function safeSegment(s: string): string {
  const clean = s.replace(/[^A-Za-z0-9._-]/g, '_')
  return clean === '' || clean === '.' || clean === '..' ? '_' : clean
}

// ---- ids -----------------------------------------------------------------------

/** Chrome's id scheme: first 16 bytes of a SHA-256, each nibble mapped to a-p. */
function hashId(data: Buffer | string): string {
  const hex = createHash('sha256').update(data).digest('hex').slice(0, 32)
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
}

function idFromKey(key: Buffer): string {
  return hashId(key)
}

/** The id Electron will give a folder: from the manifest key if present, otherwise from the absolute path. */
function idFor(dir: string, manifest: Manifest): string {
  if (typeof manifest.key === 'string') {
    try {
      return idFromKey(Buffer.from(manifest.key, 'base64'))
    } catch {
      // Fall through to the path-based id.
    }
  }
  return hashId(dir)
}

// ---- limits --------------------------------------------------------------------

/** What this extension asks for that Electron lacks, in words a user can act on. */
function limitsOf(manifest: Manifest): string[] {
  const out = new Set<string>()
  for (const key of ['action', 'browser_action', 'page_action']) {
    const a = manifest[key]
    if (!a || typeof a !== 'object') continue
    out.add((a as { default_popup?: unknown }).default_popup ? 'toolbar popup' : 'toolbar button')
  }
  if (manifest['options_page'] || manifest['options_ui']) out.add('options page')
  if (manifest['chrome_url_overrides']) out.add('new tab / page overrides')
  if (manifest['commands']) out.add('keyboard shortcuts')
  if (manifest['omnibox']) out.add('address bar keyword')
  if (manifest['side_panel']) out.add('side panel')
  if (manifest['declarative_net_request']) out.add('declarativeNetRequest (rule-based blocking)')
  const perms = Array.isArray(manifest['permissions']) ? (manifest['permissions'] as unknown[]) : []
  for (const p of perms) {
    // Host patterns (and MV2-style hosts in permissions) are supported; only API names matter here.
    if (typeof p !== 'string' || p.includes('://') || p === '<all_urls>' || SUPPORTED_PERMISSIONS.has(p)) continue
    out.add(PERMISSION_NAMES[p] ?? `chrome.${p}`)
  }
  // chrome.permissions.request is missing, so optional permissions can never be granted.
  if (Array.isArray(manifest['optional_permissions']) && (manifest['optional_permissions'] as unknown[]).length) out.add('optional permissions')
  return [...out]
}
