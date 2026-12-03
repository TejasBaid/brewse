import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SitePermission } from '../shared/protocol'

// What the user has decided about each site: its zoom, and what it may use
// (camera, location, notifications...). Kept in one small file in the profile.

export type Decision = 'allow' | 'deny'

interface Saved {
  zoom: Record<string, number>
  permissions: Record<string, Partial<Record<SitePermission, Decision>>>
}

export class Sites {
  private data: Saved = { zoom: {}, permissions: {} }
  private file: string
  private timer: NodeJS.Timeout | null = null

  constructor(dir: string) {
    this.file = join(dir, 'sites.json')
    try {
      if (existsSync(this.file)) this.data = { zoom: {}, permissions: {}, ...(JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>) }
    } catch {}
  }

  zoom(host: string): number | undefined {
    return this.data.zoom[host]
  }

  setZoom(host: string, level: number): void {
    if (Math.abs(level) < 0.01) delete this.data.zoom[host]
    else this.data.zoom[host] = level
    this.save()
  }

  decision(origin: string, permission: SitePermission): Decision | undefined {
    return this.data.permissions[origin]?.[permission]
  }

  decide(origin: string, permission: SitePermission, decision: Decision | null): void {
    const entry = (this.data.permissions[origin] ??= {})
    if (decision) entry[permission] = decision
    else delete entry[permission]
    if (!Object.keys(entry).length) delete this.data.permissions[origin]
    this.save()
  }

  /** Every site with a decision, for Settings. */
  list(): { origin: string; permissions: Partial<Record<SitePermission, Decision>>; zoom?: number }[] {
    const origins = new Set([...Object.keys(this.data.permissions)])
    return [...origins].sort().map((origin) => ({ origin, permissions: this.data.permissions[origin] ?? {} }))
  }

  forget(origin: string): void {
    delete this.data.permissions[origin]
    this.save()
  }

  clear(): void {
    this.data = { zoom: {}, permissions: {} }
    this.save()
  }

  private save(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      try {
        writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data))
        renameSync(`${this.file}.tmp`, this.file)
      } catch {}
    }, 300)
  }
}
