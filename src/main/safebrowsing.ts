import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type Threat = 'MALWARE' | 'SOCIAL_ENGINEERING' | 'UNWANTED_SOFTWARE' | 'POTENTIALLY_HARMFUL_APPLICATION'

/** Most severe first, so a URL on several lists reports the scariest one. */
const THREATS: Threat[] = ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION']
const BASE = 'https://safebrowsing.googleapis.com/v4/'
const FILE = 'safebrowsing.json'
const MINUTE = 60_000
const DEFAULT_UPDATE_WAIT = 30 * MINUTE
const DEFAULT_CACHE = 5 * MINUTE
const FULL_HASH_TIMEOUT = 5_000
/** Update bodies can run to megabytes on a first full download, so they get longer than the full-hash lookups. */
const UPDATE_TIMEOUT = 30_000
/** The longest check() will hold up a navigation waiting on Google before letting it through. */
const CHECK_BUDGET = 1_500

interface Descriptor {
  threatType: Threat
  platformType: string
  threatEntryType: 'URL'
}

/** The lists known to exist for the public API; used until (or if) the threatLists listing can't be fetched. */
const DEFAULT_LISTS: Descriptor[] = [
  { threatType: 'MALWARE', platformType: 'ANY_PLATFORM', threatEntryType: 'URL' },
  { threatType: 'SOCIAL_ENGINEERING', platformType: 'ANY_PLATFORM', threatEntryType: 'URL' },
  { threatType: 'UNWANTED_SOFTWARE', platformType: 'ANY_PLATFORM', threatEntryType: 'URL' },
]

interface ListData {
  state: string
  /** Sorted 4-byte prefixes as big-endian integers: numeric order is byte order, and it is ~4 bytes per entry instead of a string each. */
  short: Uint32Array
  /** Sorted longer prefixes (5 to 32 bytes) as latin1 strings, which compare bytewise. Rare, so a plain array is fine. */
  long: string[]
  longSet: Set<string>
  longLens: number[]
}

interface Persisted {
  version: 1
  nextUpdate?: number
  lists?: Record<string, { state: string; prefixes: Record<string, string> }>
}

interface ListUpdateResponse {
  threatType: string
  platformType: string
  threatEntryType: string
  responseType?: 'PARTIAL_UPDATE' | 'FULL_UPDATE'
  additions?: { compressionType?: string; rawHashes?: { prefixSize?: number; rawHashes?: string } }[]
  removals?: { compressionType?: string; rawIndices?: { indices?: number[] } }[]
  newClientState?: string
  checksum?: { sha256?: string }
}

interface FullHashResponse {
  matches?: { threatType?: string; threat?: { hash?: string }; cacheDuration?: string }[]
  minimumWaitDuration?: string
  negativeCacheDuration?: string
}

const listKey = (d: { threatType: string; platformType: string; threatEntryType: string }) => `${d.threatType}/${d.platformType}/${d.threatEntryType}`
const isThreat = (t: unknown): t is Threat => THREATS.includes(t as Threat)
const worse = (a: Threat | null, b: Threat): Threat => (a && THREATS.indexOf(a) <= THREATS.indexOf(b) ? a : b)
const sha256 = (s: string) => createHash('sha256').update(s, 'latin1').digest()
const log = (msg: string) => console.error(`[brewse] safe browsing: ${msg}`)

/** Durations arrive as protobuf JSON strings like "593.440s". */
function duration(s: string | undefined): number | null {
  const n = s ? parseFloat(s) : NaN
  return Number.isFinite(n) && n >= 0 ? n * 1000 : null
}

/** The spec's back-off: MIN(2^(N-1) * 15 min * (RAND + 1), 24 h) after N consecutive errors. */
function backoff(errors: number): number {
  return Math.min(2 ** (errors - 1) * 15 * MINUTE * (Math.random() + 1), 24 * 60 * MINUTE)
}

const head = (s: string) => ((s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3)) >>> 0

/** Visit both prefix arrays in the single lexicographic order the server indexes removals by (a shorter prefix sorts before a longer one it begins). */
function walk(short: Uint32Array, long: string[], visit: (isShort: boolean, i: number) => void): void {
  let i = 0
  let j = 0
  while (i < short.length || j < long.length) {
    if (j >= long.length || (i < short.length && short[i] <= head(long[j]))) visit(true, i++)
    else visit(false, j++)
  }
}

function checksum(short: Uint32Array, long: string[]): string {
  const buf = Buffer.allocUnsafe(short.length * 4 + long.reduce((n, s) => n + s.length, 0))
  let o = 0
  walk(short, long, (isShort, i) => {
    if (isShort) o = buf.writeUInt32BE(short[i], o)
    else o += buf.write(long[i], o, 'latin1')
  })
  return createHash('sha256').update(buf).digest('base64')
}

function makeList(state: string, short: Uint32Array, long: string[]): ListData {
  return { state, short, long, longSet: new Set(long), longLens: [...new Set(long.map((s) => s.length))] }
}

const emptyList = () => makeList('', new Uint32Array(0), [])

function has32(arr: Uint32Array, v: number): boolean {
  let lo = 0
  let hi = arr.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] === v) return true
    if (arr[mid] < v) lo = mid + 1
    else hi = mid - 1
  }
  return false
}

/** The local prefix (latin1) a full hash falls under, if any. */
function localMatch(list: ListData, hash: Buffer): string | null {
  if (has32(list.short, hash.readUInt32BE(0))) return hash.toString('latin1', 0, 4)
  for (const len of list.longLens) {
    const p = hash.toString('latin1', 0, len)
    if (list.longSet.has(p)) return p
  }
  return null
}

/** Removals first (indices refer to the old sorted list), then additions, then the checksum. Returns null when the result can't be trusted. */
function applyUpdate(old: ListData, res: ListUpdateResponse): ListData | null {
  if ([...(res.additions ?? []), ...(res.removals ?? [])].some((e) => e.compressionType && e.compressionType !== 'RAW')) return null
  let short = res.responseType === 'FULL_UPDATE' ? new Uint32Array(0) : old.short
  let long = res.responseType === 'FULL_UPDATE' ? [] : old.long
  const removed = (res.removals ?? []).flatMap((r) => r.rawIndices?.indices ?? [])
  if (removed.length) {
    const drop = new Uint8Array(short.length + long.length)
    for (const i of removed) drop[i] = 1
    const keptShort = new Uint32Array(short.length)
    const keptLong: string[] = []
    let ns = 0
    let k = 0
    const src = short
    walk(src, long, (isShort, i) => {
      if (drop[k++]) return
      if (isShort) keptShort[ns++] = src[i]
      else keptLong.push(long[i])
    })
    short = keptShort.slice(0, ns)
    long = keptLong
  }
  const addShort: number[] = []
  const addLong: string[] = []
  for (const a of res.additions ?? []) {
    const size = a.rawHashes?.prefixSize ?? 4
    const raw = Buffer.from(a.rawHashes?.rawHashes ?? '', 'base64')
    if (size < 4 || size > 32 || raw.length % size) return null
    for (let o = 0; o < raw.length; o += size) {
      if (size === 4) addShort.push(raw.readUInt32BE(o))
      else addLong.push(raw.toString('latin1', o, o + size))
    }
  }
  if (addShort.length) {
    const merged = new Uint32Array(short.length + addShort.length)
    merged.set(short)
    merged.set(addShort, short.length)
    short = merged.sort()
  }
  if (addLong.length) long = [...long, ...addLong].sort()
  const expected = res.checksum?.sha256
  if (expected && checksum(short, long) !== expected) return null
  return makeList(res.newClientState ?? '', short, long)
}

// ---- canonicalization -------------------------------------------------------

/** Undo percent-escapes until none are left, as the spec asks (so %2525 ends up as %). Works on latin1 strings, one char per byte. */
function unescapeAll(s: string): string {
  for (;;) {
    const next = s.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    if (next === s) return s
    s = next
  }
}

function escape(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out += c <= 32 || c >= 127 || c === 0x23 || c === 0x25 ? `%${c.toString(16).toUpperCase().padStart(2, '0')}` : s[i]
  }
  return out
}

/** inet_aton forms (1 to 4 parts, each decimal, octal or hex) to a dotted quad; null when the host isn't an IPv4 address. */
function ipv4(host: string): string | null {
  const parts = host.split('.')
  if (parts.length > 4) return null
  const nums: number[] = []
  for (const p of parts) {
    if (/^0x[0-9a-f]*$/.test(p)) nums.push(p.length > 2 ? parseInt(p.slice(2), 16) : 0)
    else if (/^0[0-7]*$/.test(p)) nums.push(parseInt(p, 8))
    else if (/^[1-9]\d*$/.test(p)) nums.push(parseInt(p, 10))
    else return null
  }
  const last = nums.pop()!
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return null
  const v = nums.reduce((acc, n, i) => acc + n * 256 ** (3 - i), last)
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.')
}

function normalizePath(p: string): string {
  const segs = (p.startsWith('/') ? p : `/${p}`).split('/')
  const out: string[] = []
  for (const seg of segs) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  const last = segs[segs.length - 1]
  const trailing = last === '' || last === '.' || last === '..'
  return `/${out.join('/')}${trailing && out.length ? '/' : ''}`
}

/**
 * Hand-parsed rather than through WHATWG URL, which re-escapes and normalizes
 * in its own ways; the hashes only match Google's if we canonicalize exactly as
 * the spec does. Each part is unescaped separately so an escaped '?' or '/'
 * can't change where the host, path and query split.
 */
function canonicalize(input: string): { host: string; path: string; query: string | null; ip: boolean } | null {
  let s = Buffer.from(input.replace(/[\t\r\n]/g, ''), 'utf8')
    .toString('latin1')
    .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '')
  const hash = s.indexOf('#')
  if (hash >= 0) s = s.slice(0, hash)
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(s)
  if (scheme) s = s.slice(scheme[0].length)
  let end = s.search(/[/?]/)
  if (end < 0) end = s.length
  const rest = s.slice(end)
  const q = rest.indexOf('?')
  const authority = s.slice(0, end)
  // Drop userinfo and port; neither is part of the expression.
  let host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '')
  host = unescapeAll(host)
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/^\.+|\.+$/g, '')
    .replace(/\.{2,}/g, '.')
  if (!host) return null
  const ip = ipv4(host)
  const path = normalizePath(unescapeAll(q >= 0 ? rest.slice(0, q) : rest))
  const query = q >= 0 ? escape(unescapeAll(rest.slice(q + 1))) : null
  return { host: escape(ip ?? host), path: escape(path), query, ip: ip !== null || host.startsWith('[') }
}

/** The canonical URL expressions (host suffix × path prefix combinations) for a URL, per the Safe Browsing spec. */
export function urlExpressions(url: string): string[] {
  const c = canonicalize(url)
  if (!c) return []
  const hosts = [c.host]
  if (!c.ip) {
    // Up to four suffixes drawn from the last five components, never the bare TLD.
    const parts = c.host.split('.')
    for (let i = Math.max(1, parts.length - 5); i <= parts.length - 2; i++) hosts.push(parts.slice(i).join('.'))
  }
  const paths = c.query !== null ? [`${c.path}?${c.query}`, c.path] : [c.path]
  let prefix = '/'
  paths.push(prefix)
  for (const dir of c.path.split('/').slice(1, -1).slice(0, 3)) paths.push((prefix += `${dir}/`))
  const out = new Set<string>()
  for (const h of hosts) for (const p of paths) out.add(h + p)
  return [...out]
}

// ---- client -----------------------------------------------------------------

/**
 * Google Safe Browsing v4 Update API client. Keeps a local database of hash
 * prefixes so the common case (no match) never leaves the machine, and only on
 * a prefix hit asks Google for the full hashes behind that prefix. Google never
 * sees the URL, only a short prefix shared by many others.
 */
export class SafeBrowsing {
  private apiKey: string | undefined
  private dataDir: string
  private client: { clientId: string; clientVersion: string }
  private descriptors: Descriptor[] = DEFAULT_LISTS
  private discovered = false
  private lists = new Map<string, ListData>()
  private loaded = false
  private running = false
  private timer: NodeJS.Timeout | null = null
  private nextUpdate = 0
  private updateErrors = 0
  private saving: Promise<void> = Promise.resolve()
  /** Full hash (latin1) -> threat, until the server's cacheDuration runs out. */
  private positive = new Map<string, { threat: Threat; expires: number }>()
  /** Prefix (latin1) -> when Google's "nothing here" answer for it expires. */
  private negative = new Map<string, number>()
  private inflight = new Map<string, Promise<void>>()
  private fullHashErrors = 0
  private fullHashBlockedUntil = 0

  constructor(opts: { apiKey: string | undefined; dataDir: string; clientId: string; clientVersion: string }) {
    this.apiKey = opts.apiKey || undefined
    this.dataDir = opts.dataDir
    this.client = { clientId: opts.clientId, clientVersion: opts.clientVersion }
  }

  /** True when an API key was given. */
  get enabled(): boolean {
    return !!this.apiKey
  }

  /** Begin fetching list updates now and then on the server's schedule. Loads persisted state from dataDir first. No-op when disabled. */
  start(): void {
    if (!this.enabled || this.running) return
    this.running = true
    void (async () => {
      if (!this.loaded) await this.load()
      this.loaded = true
      // A persisted wait still applies across restarts; clamp it in case the clock jumped.
      if (this.running) this.schedule(Math.min(Math.max(0, this.nextUpdate - Date.now()), 24 * 60 * MINUTE))
    })()
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** null when safe or unknown, the threat type when the URL matches a list and the full hash is confirmed. Never throws. */
  async check(url: string): Promise<Threat | null> {
    try {
      if (!this.enabled || !this.loaded || !/^https?:\/\//i.test(url)) return null
      const hashes = urlExpressions(url).map(sha256)
      const now = Date.now()
      const need = new Set<string>()
      let found: Threat | null = null
      for (const h of hashes) {
        const pos = this.positive.get(h.toString('latin1'))
        if (pos && pos.expires > now) {
          found = worse(found, pos.threat)
          continue
        }
        for (const list of this.lists.values()) {
          const prefix = localMatch(list, h)
          if (prefix && !((this.negative.get(prefix) ?? 0) > now)) need.add(prefix)
        }
      }
      if (found || !need.size) return found
      if (now < this.fullHashBlockedUntil) {
        log('prefix match but full-hash requests are paused; allowing')
        return null
      }
      // Fail open if Google is slow: the request keeps going and fills the cache, so a reload will catch it.
      const answered = await Promise.race([this.fullHashes([...need]).then(() => true), new Promise<false>((r) => setTimeout(() => r(false), CHECK_BUDGET))])
      if (!answered) {
        log(`full-hash lookup took over ${CHECK_BUDGET}ms; allowing ${url.slice(0, 100)}`)
        return null
      }
      const after = Date.now()
      for (const h of hashes) {
        const pos = this.positive.get(h.toString('latin1'))
        if (pos && pos.expires > after) found = worse(found, pos.threat)
      }
      return found
    } catch (e) {
      log(`check failed: ${(e as Error).message}`)
      return null
    }
  }

  // ---- network ---------------------------------------------------------------

  private async api<T>(path: string, body: unknown, timeout: number): Promise<T> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeout)
    try {
      const res = await fetch(`${BASE}${path}?key=${encodeURIComponent(this.apiKey ?? '')}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      })
      if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`)
      return (await res.json()) as T
    } finally {
      clearTimeout(timer)
    }
  }

  /** Pick the lists this key can actually fetch (PHA, for one, isn't offered on every platform), preferring ANY_PLATFORM then OSX. */
  private async discover(): Promise<void> {
    try {
      const res = await this.api<{ threatLists?: { threatType: string; platformType: string; threatEntryType: string }[] }>('threatLists', undefined, FULL_HASH_TIMEOUT)
      const available = new Set((res.threatLists ?? []).map(listKey))
      const picked: Descriptor[] = []
      for (const threatType of THREATS) {
        const platformType = ['ANY_PLATFORM', 'OSX'].find((p) => available.has(listKey({ threatType, platformType: p, threatEntryType: 'URL' })))
        if (platformType) picked.push({ threatType, platformType, threatEntryType: 'URL' })
      }
      if (picked.length) this.descriptors = picked
      this.discovered = true
      const keep = new Set(this.descriptors.map(listKey))
      for (const k of this.lists.keys()) if (!keep.has(k)) this.lists.delete(k)
    } catch (e) {
      log(`could not list threat lists, using defaults: ${(e as Error).message}`)
    }
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.update(), ms)
    this.timer.unref?.()
  }

  private async update(): Promise<void> {
    if (!this.running) return
    try {
      if (!this.discovered) await this.discover()
      const res = await this.api<{ listUpdateResponses?: ListUpdateResponse[]; minimumWaitDuration?: string }>(
        'threatListUpdates:fetch',
        {
          client: this.client,
          listUpdateRequests: this.descriptors.map((d) => ({ ...d, state: this.lists.get(listKey(d))?.state ?? '', constraints: { supportedCompressions: ['RAW'] } })),
        },
        UPDATE_TIMEOUT,
      )
      let reset = false
      for (const r of res.listUpdateResponses ?? []) {
        const k = listKey(r)
        const next = applyUpdate(this.lists.get(k) ?? emptyList(), r)
        if (next) this.lists.set(k, next)
        else {
          // The spec's recovery: drop the list and ask again with an empty state, which gets a full update.
          log(`${k} failed its checksum; resetting`)
          this.lists.set(k, emptyList())
          reset = true
        }
      }
      this.updateErrors = 0
      const wait = duration(res.minimumWaitDuration) ?? (reset ? MINUTE : DEFAULT_UPDATE_WAIT)
      this.nextUpdate = Date.now() + wait
      this.save()
      if (this.running) this.schedule(wait)
    } catch (e) {
      const wait = backoff(++this.updateErrors)
      log(`update failed (${(e as Error).message}); retrying in ${Math.round(wait / MINUTE)} min`)
      if (this.running) this.schedule(wait)
    }
  }

  /** Ask Google for the full hashes behind some prefixes and fill both caches. Never rejects. Concurrent asks for the same prefixes share one request. */
  private fullHashes(prefixes: string[]): Promise<void> {
    const key = prefixes.sort().join('\0')
    const existing = this.inflight.get(key)
    if (existing) return existing
    const job = (async () => {
      try {
        const res = await this.api<FullHashResponse>(
          'fullHashes:find',
          {
            client: this.client,
            clientStates: [...this.lists.values()].map((l) => l.state).filter(Boolean),
            threatInfo: {
              threatTypes: [...new Set(this.descriptors.map((d) => d.threatType))],
              platformTypes: [...new Set(this.descriptors.map((d) => d.platformType))],
              threatEntryTypes: ['URL'],
              threatEntries: prefixes.map((p) => ({ hash: Buffer.from(p, 'latin1').toString('base64') })),
            },
          },
          FULL_HASH_TIMEOUT,
        )
        const now = Date.now()
        this.prune(now)
        for (const m of res.matches ?? []) {
          if (!isThreat(m.threatType) || !m.threat?.hash) continue
          const full = Buffer.from(m.threat.hash, 'base64').toString('latin1')
          const expires = now + (duration(m.cacheDuration) ?? DEFAULT_CACHE)
          const prev = this.positive.get(full)
          const threat = prev && prev.expires > now ? worse(prev.threat, m.threatType) : m.threatType
          this.positive.set(full, { threat, expires: Math.max(expires, prev?.expires ?? 0) })
        }
        const negative = now + (duration(res.negativeCacheDuration) ?? DEFAULT_CACHE)
        for (const p of prefixes) this.negative.set(p, negative)
        this.fullHashErrors = 0
        this.fullHashBlockedUntil = now + (duration(res.minimumWaitDuration) ?? 0)
      } catch (e) {
        const wait = backoff(++this.fullHashErrors)
        this.fullHashBlockedUntil = Date.now() + wait
        log(`full-hash lookup failed (${(e as Error).message}); pausing lookups for ${Math.round(wait / MINUTE)} min`)
      } finally {
        this.inflight.delete(key)
      }
    })()
    this.inflight.set(key, job)
    return job
  }

  /** Drop expired cache entries once the caches get big, so a long session doesn't grow them without bound. */
  private prune(now: number): void {
    if (this.positive.size + this.negative.size < 5_000) return
    for (const [k, v] of this.positive) if (v.expires <= now) this.positive.delete(k)
    for (const [k, v] of this.negative) if (v <= now) this.negative.delete(k)
  }

  // ---- persistence -----------------------------------------------------------

  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(join(this.dataDir, FILE), 'utf8')) as Persisted
      if (raw.version !== 1) return
      for (const [k, v] of Object.entries(raw.lists ?? {})) {
        const short: number[] = []
        const long: string[] = []
        for (const [len, b64] of Object.entries(v.prefixes ?? {})) {
          const size = Number(len)
          const buf = Buffer.from(b64, 'base64')
          if (!(size >= 4 && size <= 32) || buf.length % size) continue
          for (let o = 0; o < buf.length; o += size) {
            if (size === 4) short.push(buf.readUInt32BE(o))
            else long.push(buf.toString('latin1', o, o + size))
          }
        }
        this.lists.set(k, makeList(v.state ?? '', Uint32Array.from(short).sort(), long.sort()))
      }
      this.nextUpdate = raw.nextUpdate ?? 0
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`could not read saved lists, starting fresh: ${(e as Error).message}`)
      this.lists.clear()
    }
  }

  /** Serialized writes, tmp + rename, so a crash mid-write leaves the previous database intact. */
  private save(): void {
    this.saving = this.saving.then(async () => {
      const file = join(this.dataDir, FILE)
      const tmp = `${file}.tmp`
      try {
        const lists: NonNullable<Persisted['lists']> = {}
        for (const [k, l] of this.lists) {
          const short = Buffer.allocUnsafe(l.short.length * 4)
          l.short.forEach((v, i) => short.writeUInt32BE(v, i * 4))
          const prefixes: Record<string, string> = { '4': short.toString('base64') }
          for (const len of l.longLens) prefixes[len] = Buffer.from(l.long.filter((s) => s.length === len).join(''), 'latin1').toString('base64')
          lists[k] = { state: l.state, prefixes }
        }
        const data: Persisted = { version: 1, nextUpdate: this.nextUpdate, lists }
        await mkdir(this.dataDir, { recursive: true })
        await writeFile(tmp, JSON.stringify(data))
        await rename(tmp, file)
      } catch (e) {
        log(`could not save lists: ${(e as Error).message}`)
      }
    })
  }
}
