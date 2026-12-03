import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { app, shell, type DownloadItem, type Session } from 'electron'
import type { DownloadInfo } from '../shared/protocol'

// Downloads go to ~/Downloads under their own name (made unique), and are
// listed in the window while they run and afterwards. A file that can run
// code on the Mac is downloaded into a holding folder in the profile instead,
// and only moved to Downloads when the user says to keep it.
// macOS marks every downloaded file as coming from the internet (Chromium
// sets the quarantine attribute), so Gatekeeper still checks it on first open.

/** Kinds of file that can run code when opened. */
const DANGEROUS = new Set(['.app', '.command', '.sh', '.pkg', '.mpkg', '.dmg', '.terminal', '.tool', '.scpt', '.applescript', '.workflow', '.jar', '.exe', '.msi', '.bat', '.ps1', '.py', '.rb', '.pl', '.osx', '.action', '.prefpane', '.kext'])
const KEPT = 50

interface Live {
  info: DownloadInfo
  item?: DownloadItem
  /** Where a file that can run code waits, until it is kept or discarded. */
  held?: string
}

export class Downloads extends EventEmitter {
  private list: Live[] = []
  private file: string
  private dir: string
  private holding: string
  private sessions = new WeakSet<Session>()

  constructor(userData: string) {
    super()
    this.file = join(userData, 'downloads.json')
    this.dir = app.getPath('downloads')
    this.holding = join(userData, 'held-downloads')
    // Anything left in the holding folder from before was never kept.
    rmSync(this.holding, { recursive: true, force: true })
    try {
      if (existsSync(this.file)) {
        const saved = JSON.parse(readFileSync(this.file, 'utf8')) as DownloadInfo[]
        // Anything still under way when Brewse last closed did not finish.
        this.list = saved.map((info) => ({ info: info.state === 'progressing' || info.state === 'paused' || info.state === 'dangerous' ? { ...info, state: 'interrupted' } : info }))
      }
    } catch {}
  }

  /** Take over downloads for a session. A private session's downloads are not remembered after it ends. */
  watch(ses: Session, opts: { private?: boolean } = {}): void {
    if (this.sessions.has(ses)) return
    this.sessions.add(ses)
    ses.on('will-download', (_e, item) => this.start(item, opts.private ?? false))
  }

  private unique(name: string): string {
    const ext = extname(name)
    const stem = basename(name, ext)
    let candidate = join(this.dir, name)
    for (let n = 2; existsSync(candidate) || this.list.some((d) => d.info.path === candidate && d.info.state !== 'cancelled'); n++) candidate = join(this.dir, `${stem} (${n})${ext}`)
    return candidate
  }

  private start(item: DownloadItem, isPrivate: boolean): void {
    const filename = item.getFilename() || 'download'
    const path = this.unique(filename)
    const dangerous = DANGEROUS.has(extname(filename).toLowerCase())
    const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const held = dangerous ? join(this.holding, id, basename(path)) : undefined
    if (held) mkdirSync(join(this.holding, id), { recursive: true })
    item.setSavePath(held ?? path)
    const info: DownloadInfo = { id, url: item.getURL(), filename: basename(path), path, received: 0, total: item.getTotalBytes(), state: dangerous ? 'dangerous' : 'progressing', started: Date.now() }
    const live: Live = { info, item, held }
    this.list.unshift(live)
    item.on('updated', (_e, state) => {
      info.received = item.getReceivedBytes()
      info.total = item.getTotalBytes()
      if (info.state !== 'dangerous') info.state = state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'progressing'
      this.changed()
    })
    item.once('done', (_e, state) => {
      info.received = item.getReceivedBytes()
      live.item = undefined
      // A held file stays held, whole, until the user decides.
      if (live.held && state === 'completed') {
        this.changed(true)
        return
      }
      info.state = state
      if (state === 'completed' && process.platform === 'darwin') app.dock?.downloadFinished(path)
      this.changed(true)
      this.emit('done', info)
      if (isPrivate) setTimeout(() => this.forget(info.id), 0)
    })
    this.changed(true)
    this.emit('started', info)
  }

  all(): DownloadInfo[] {
    return this.list.map((d) => d.info)
  }

  /** A file of a dangerous kind: the user chose to keep it after all. It goes on, or moves, to Downloads. */
  keep(id: string): void {
    const d = this.find(id)
    if (!d?.held || d.info.state !== 'dangerous') return
    const held = d.held
    d.held = undefined
    if (d.item) {
      // Still arriving: it finishes where it is, and is moved when it has.
      d.info.state = 'progressing'
      d.item.once('done', (_e, state) => state === 'completed' && this.place(d, held))
    } else this.place(d, held)
    this.changed(true)
  }

  private place(d: Live, held: string): void {
    d.info.path = this.unique(d.info.filename)
    d.info.filename = basename(d.info.path)
    try {
      renameSync(held, d.info.path)
      d.info.state = 'completed'
      if (process.platform === 'darwin') app.dock?.downloadFinished(d.info.path)
    } catch {
      d.info.state = 'interrupted'
    }
    rmSync(join(held, '..'), { recursive: true, force: true })
    this.changed(true)
  }

  cancel(id: string): void {
    const d = this.find(id)
    if (!d) return
    d.item?.cancel()
    if (d.held) {
      rmSync(join(d.held, '..'), { recursive: true, force: true })
      d.held = undefined
      d.info.state = 'cancelled'
      this.changed(true)
    }
  }

  pause(id: string): void {
    this.find(id)?.item?.pause()
  }

  resume(id: string): void {
    const d = this.find(id)
    if (d?.item?.canResume()) d.item.resume()
  }

  open(id: string): void {
    const d = this.find(id)
    if (d?.info.state === 'completed' && existsSync(d.info.path)) void shell.openPath(d.info.path)
  }

  reveal(id: string): void {
    const d = this.find(id)
    if (d && existsSync(d.info.path)) shell.showItemInFolder(d.info.path)
  }

  /** Take a finished download off the list. The file stays where it is. */
  forget(id: string): void {
    const d = this.find(id)
    if (d?.item) return
    this.list = this.list.filter((x) => x !== d)
    this.changed(true)
  }

  clear(): void {
    this.list = this.list.filter((d) => d.item)
    this.changed(true)
  }

  private find(id: string): Live | undefined {
    return this.list.find((d) => d.info.id === id)
  }

  private timer: NodeJS.Timeout | null = null
  private changed(save = false): void {
    // Progress comes many times a second; the window is told at most every 200ms.
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = null
        this.emit('changed', this.all())
      }, 200)
    if (save) {
      try {
        writeFileSync(`${this.file}.tmp`, JSON.stringify(this.all().slice(0, KEPT)))
        renameSync(`${this.file}.tmp`, this.file)
      } catch {}
    }
  }
}
