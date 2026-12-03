import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { safeStorage } from 'electron'

export interface Login {
  id: string
  origin: string
  username: string
  created: number
  used: number
}

interface Stored extends Login {
  password: string
}

interface Vault {
  logins: Stored[]
  never: string[]
}

/** Saved logins keep only the scheme+host+port, so 'https://x.com/login?next=/' and 'https://x.com' are the same site. Unparseable input is kept as-is and simply never matches a page. */
function originOf(input: string): string {
  try {
    const o = new URL(input).origin
    return o === 'null' ? input : o
  } catch {
    return input
  }
}

const strip = ({ id, origin, username, created, used }: Stored): Login => ({ id, origin, username, created, used })

/**
 * The password vault. The whole thing (logins and the never-save list) is one JSON blob encrypted
 * with safeStorage, whose key lives in the macOS Keychain, so the file on disk is useless without
 * this user's login. Passwords never leave this class except through password(), which callers use
 * only to fill a form or to reveal one after Touch ID.
 */
export class Passwords {
  private vault: Vault | null = null

  constructor(private file: string) {}

  list(): Login[] {
    return this.load()
      .logins.map(strip)
      .sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username))
  }

  find(origin: string): Login[] {
    const o = originOf(origin)
    return this.load()
      .logins.filter((l) => l.origin === o)
      .sort((a, b) => b.used - a.used)
      .map(strip)
  }

  save(origin: string, username: string, password: string): Login {
    this.writable()
    const login = this.upsert(origin, username, password)
    this.write()
    return strip(login)
  }

  password(id: string): string | undefined {
    return this.load().logins.find((l) => l.id === id)?.password
  }

  touch(id: string): void {
    const login = this.load().logins.find((l) => l.id === id)
    if (!login) return
    this.writable()
    login.used = Date.now()
    this.write()
  }

  remove(id: string): void {
    this.writable()
    const vault = this.load()
    const before = vault.logins.length
    vault.logins = vault.logins.filter((l) => l.id !== id)
    if (vault.logins.length !== before) this.write()
  }

  /** Bulk import (e.g. a browser's CSV export): rows without an http(s) origin or a password are skipped, and the vault is written once. */
  importMany(rows: { origin: string; username: string; password: string }[]): number {
    this.writable()
    let n = 0
    for (const row of rows) {
      if (!row.password || !/^https?:\/\//i.test(originOf(row.origin ?? ''))) continue
      this.upsert(row.origin, row.username ?? '', row.password)
      n++
    }
    if (n) this.write()
    return n
  }

  isKnown(origin: string, username: string, password: string): boolean {
    const o = originOf(origin)
    return this.load().logins.some((l) => l.origin === o && l.username === username && l.password === password)
  }

  never(origin: string): void {
    const o = originOf(origin)
    const vault = this.load()
    if (vault.never.includes(o)) return
    this.writable()
    vault.never.push(o)
    this.write()
  }

  isNever(origin: string): boolean {
    return this.load().never.includes(originOf(origin))
  }

  // ---- storage ---------------------------------------------------------------

  private upsert(origin: string, username: string, password: string): Stored {
    const o = originOf(origin)
    const vault = this.load()
    const now = Date.now()
    let login = vault.logins.find((l) => l.origin === o && l.username === username)
    if (login) login.password = password
    else vault.logins.push((login = { id: randomUUID(), origin: o, username, password, created: now, used: now }))
    return login
  }

  /**
   * Reads the vault on first use. A file that exists but can't be decrypted throws (and stays
   * unloaded) instead of reading as empty, so a Keychain hiccup can never lead to the next save
   * overwriting every stored login.
   */
  private load(): Vault {
    if (this.vault) return this.vault
    if (!existsSync(this.file)) return (this.vault = { logins: [], never: [] })
    if (!safeStorage.isEncryptionAvailable()) throw new Error('password storage is unavailable: the system keychain cannot be reached')
    const parsed = JSON.parse(safeStorage.decryptString(readFileSync(this.file))) as Partial<Vault>
    return (this.vault = { logins: Array.isArray(parsed.logins) ? parsed.logins : [], never: Array.isArray(parsed.never) ? parsed.never : [] })
  }

  /** Checked before any change, so a refused save also leaves the in-memory vault untouched instead of holding a login that was never persisted. */
  private writable(): void {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('refusing to save passwords: the system keychain is unavailable')
  }

  /** Never falls back to plaintext. tmp + rename means a crash mid-write leaves the old vault intact rather than a truncated one. */
  private write(): void {
    this.writable()
    const blob = safeStorage.encryptString(JSON.stringify(this.vault ?? { logins: [], never: [] }))
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, blob, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}
