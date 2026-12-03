import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeStorage } from 'electron'

// The keys Brewse uses (Anthropic, Jev, Safe Browsing) are kept here,
// encrypted with a key that lives in the macOS Keychain, not in a .env file
// in the app's folder. A key in the environment still wins, so development
// with a .env file works as before.

export type KeyName = 'ANTHROPIC_API_KEY' | 'JEV_API_KEY' | 'SAFE_BROWSING_API_KEY'
export const KEY_NAMES: KeyName[] = ['ANTHROPIC_API_KEY', 'JEV_API_KEY', 'SAFE_BROWSING_API_KEY']

export class Vault {
  private file: string
  private keys: Partial<Record<KeyName, string>> = {}
  /** Keys that came from the environment when the app started, which the vault does not override. */
  private fromEnv = new Set<KeyName>()

  constructor(userData: string) {
    this.file = join(userData, 'keys.bin')
    for (const name of KEY_NAMES) if (process.env[name]) this.fromEnv.add(name)
    try {
      if (existsSync(this.file) && safeStorage.isEncryptionAvailable()) this.keys = JSON.parse(safeStorage.decryptString(readFileSync(this.file))) as typeof this.keys
    } catch (e) {
      console.error('[brewse] could not read the saved keys:', (e as Error).message)
    }
  }

  get(name: KeyName): string | undefined {
    return process.env[name] && this.fromEnv.has(name) ? process.env[name] : this.keys[name]
  }

  /** Where each key comes from, never the key itself. */
  status(): Record<KeyName, 'env' | 'saved' | 'none'> {
    const out = {} as Record<KeyName, 'env' | 'saved' | 'none'>
    for (const name of KEY_NAMES) out[name] = this.fromEnv.has(name) ? 'env' : this.keys[name] ? 'saved' : 'none'
    return out
  }

  set(name: KeyName, value: string | null): void {
    if (!KEY_NAMES.includes(name)) throw new Error(`unknown key ${name}`)
    if (!safeStorage.isEncryptionAvailable()) throw new Error('The Keychain is not available, so the key cannot be saved safely.')
    const trimmed = value?.trim()
    if (trimmed) this.keys[name] = trimmed
    else delete this.keys[name]
    writeFileSync(`${this.file}.tmp`, safeStorage.encryptString(JSON.stringify(this.keys)), { mode: 0o600 })
    renameSync(`${this.file}.tmp`, this.file)
    chmodSync(this.file, 0o600)
  }

  /** The keys to hand to the core process. */
  env(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const name of KEY_NAMES) {
      const v = this.get(name)
      if (v) out[name] = v
    }
    return out
  }
}
