import { EventEmitter } from 'node:events'
import { desktopCapturer, systemPreferences, webContents, type Session, type WebContents } from 'electron'
import type { PermissionPrompt, SitePermission } from '../shared/protocol'
import type { Sites } from './sites'

// What a site may use is the user's to decide. A request that has not been
// decided is put to the user in the window the page is in (see Window.tsx),
// and a choice to always allow or block is remembered per site. Private
// windows ask every time and remember nothing. Agent profiles never get
// anything (see tabs.ts).

/** Granted without asking: they cannot reach anything private. */
const ALWAYS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock', 'speaker-selection'])

const ASKABLE: Record<string, SitePermission> = {
  geolocation: 'geolocation',
  notifications: 'notifications',
  'clipboard-read': 'clipboard-read',
  midi: 'midi',
  midiSysex: 'midi',
  'idle-detection': 'idle-detection',
  'storage-access': 'storage-access',
  'top-level-storage-access': 'storage-access',
  'window-management': 'window-management',
  'display-capture': 'display-capture',
}

const originOf = (url: string) => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

interface Pending extends PermissionPrompt {
  resolve: (allow: boolean, remember: boolean) => void
}

export class Permissions extends EventEmitter {
  private pending = new Map<string, Pending>()
  private seq = 0

  constructor(
    private sites: Sites,
    /** Which tab a page belongs to; prompts are shown only for tabs the user has. */
    private tabOf: (wc: WebContents) => string | undefined,
  ) {
    super()
  }

  /** Ask the user, unless it is already decided. Resolves with whether the site may have it. */
  private ask(wc: WebContents, origin: string, permission: SitePermission, remember: boolean): Promise<boolean> {
    const decided = remember ? this.sites.decision(origin, permission) : undefined
    if (decided) return Promise.resolve(decided === 'allow')
    const tab = this.tabOf(wc)
    if (!tab || !origin.startsWith('http')) return Promise.resolve(false)
    // The same question from the same page is asked once.
    for (const p of this.pending.values()) {
      if (p.tab === tab && p.origin === origin && p.permission === permission) {
        return new Promise((resolve) => {
          const previous = p.resolve
          p.resolve = (allow, keep) => {
            previous(allow, keep)
            resolve(allow)
          }
        })
      }
    }
    return new Promise((resolve) => {
      const id = `p${++this.seq}`
      const prompt: Pending = {
        id,
        tab,
        origin,
        permission,
        resolve: (allow, keep) => {
          if (keep && remember) this.sites.decide(origin, permission, allow ? 'allow' : 'deny')
          resolve(allow)
        },
      }
      this.pending.set(id, prompt)
      this.emit('prompt', { id, tab, origin, permission } satisfies PermissionPrompt)
      // Leaving the page drops the question.
      const drop = () => this.answer(id, false, false)
      wc.once('did-navigate', drop)
      wc.once('destroyed', drop)
    })
  }

  answer(id: string, allow: boolean, remember: boolean): void {
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    p.resolve(allow, remember)
    this.emit('answered', id)
  }

  /** Questions still waiting, for a window that has just opened. */
  open(): PermissionPrompt[] {
    return [...this.pending.values()].map(({ resolve: _r, ...p }) => p)
  }

  /** Take over permission requests for one of the user's sessions. */
  install(ses: Session, opts: { private?: boolean } = {}): void {
    const remember = !opts.private
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (ALWAYS.has(permission)) return callback(true)
      const origin = originOf(details.requestingUrl || wc.getURL())
      if (permission === 'media') {
        const types = (details as Electron.MediaAccessPermissionRequest).mediaTypes ?? []
        const wanted: SitePermission[] = types.length ? types.map((t) => (t === 'video' ? 'camera' : 'microphone')) : ['camera', 'microphone']
        void (async () => {
          for (const p of [...new Set(wanted)]) {
            if (!(await this.ask(wc, origin, p, remember))) return callback(false)
            // macOS asks too, once, for the app as a whole.
            if (process.platform === 'darwin') await systemPreferences.askForMediaAccess(p === 'camera' ? 'camera' : 'microphone').catch(() => false)
          }
          callback(true)
        })()
        return
      }
      const asked = ASKABLE[permission]
      if (!asked) return callback(false)
      void this.ask(wc, origin, asked, remember).then(callback)
    })
    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      if (ALWAYS.has(permission)) return true
      if (!remember) return false
      const origin = originOf(requestingOrigin || details.requestingUrl || '')
      const asked = permission === 'media' ? ((details as { mediaType?: string }).mediaType === 'video' ? 'camera' : 'microphone') : ASKABLE[permission]
      return !!asked && this.sites.decision(origin, asked) === 'allow'
    })
    // Sharing the screen: the site must be allowed first; then macOS's own picker chooses what is shared.
    ses.setDisplayMediaRequestHandler(
      (request, callback) => {
        const target = request.frame ? (webContents.fromFrame(request.frame) ?? null) : null
        const origin = originOf(request.securityOrigin || request.frame?.url || '')
        void (async () => {
          if (!target || !(await this.ask(target, origin, 'display-capture', remember))) return callback({})
          const sources = await desktopCapturer.getSources({ types: ['screen'] }).catch(() => [])
          callback(sources[0] ? { video: sources[0] } : {})
        })()
      },
      { useSystemPicker: true },
    )
  }
}
