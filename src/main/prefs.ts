import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Settings that belong to the browser around the pages, and so live with the
// main process: the look, crash reports, updates, profiles. The agent's own
// settings stay in the core's database.

export interface Prefs {
  theme: 'system' | 'light' | 'dark'
  /** Send crash reports, when a server is configured. Off unless the user turns it on. */
  sendCrashes: boolean
  updateChannel: 'latest' | 'beta'
  /** The user's profiles besides the default one: separate sign-ins and cookies, each in its own windows. */
  profiles: { id: string; name: string }[]
  /** Forget tasks older than this many days; 0 keeps them. */
  keepTasksDays: number
  /** Forget history older than this many days; 0 keeps it. */
  keepHistoryDays: number
  /** Check pages against Google Safe Browsing (needs a key, see Settings). */
  safeBrowsing: boolean
}

const DEFAULTS: Prefs = { theme: 'system', sendCrashes: false, updateChannel: 'latest', profiles: [], keepTasksDays: 0, keepHistoryDays: 0, safeBrowsing: true }

export class PrefStore {
  private file: string
  data: Prefs

  constructor(userData: string) {
    this.file = join(userData, 'prefs.json')
    let saved: Partial<Prefs> = {}
    try {
      if (existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Prefs>
    } catch {}
    this.data = { ...DEFAULTS, ...saved }
  }

  set(patch: Partial<Prefs>): Prefs {
    // Only known settings, with the type each one has.
    for (const [key, value] of Object.entries(patch) as [keyof Prefs, unknown][]) {
      if (!(key in DEFAULTS) || typeof value !== typeof DEFAULTS[key]) continue
      ;(this.data as unknown as Record<string, unknown>)[key] = value
    }
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2))
      renameSync(`${this.file}.tmp`, this.file)
    } catch {}
    return this.data
  }
}
