// Automatic updates for packaged builds, via electron-updater. Feeds come from the
// `publish` section of electron-builder.yml (baked into app-update.yml at package time).
import { app } from 'electron'
// electron-updater is CommonJS and defines `autoUpdater` as a lazy getter, which Node's
// ESM loader cannot see as a named export, so take the module object and read it from there.
import electronUpdater from 'electron-updater'
import type { AppUpdater } from 'electron-updater'

export type UpdateState = {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'disabled'
  version?: string
  percent?: number
  error?: string
}

const FIRST_CHECK_MS = 30_000
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? 'unknown error'

export function initUpdater(opts: { onState: (s: UpdateState) => void; channel?: 'latest' | 'beta' }): {
  check: () => void
  installNow: () => void
  state: () => UpdateState
} {
  let current: UpdateState = { status: 'idle' }
  const set = (next: UpdateState) => {
    current = next
    try {
      opts.onState(next)
    } catch {
      // A listener's mistake must not stop updates.
    }
  }

  // Development runs and anyone who opts out never touch the network.
  if (!app.isPackaged || process.env['BREWSE_NO_UPDATES']) {
    set({ status: 'disabled' })
    return { check: () => {}, installNow: () => {}, state: () => current }
  }

  let updater: AppUpdater
  try {
    updater = electronUpdater.autoUpdater
    updater.autoDownload = true
    updater.autoInstallOnAppQuit = true
    updater.allowPrerelease = opts.channel === 'beta'
    // Beta builds read beta-mac.yml, which stable releases also write
    // (generateUpdatesFilesForAllChannels), so beta users get both.
    if (opts.channel === 'beta') updater.channel = 'beta'
    // Setting a channel turns downgrades on; a beta user should never be moved backwards.
    updater.allowDowngrade = false
    updater.logger = null
  } catch (e) {
    set({ status: 'error', error: message(e) })
    return { check: () => {}, installNow: () => {}, state: () => current }
  }

  updater.on('checking-for-update', () => set({ status: 'checking' }))
  updater.on('update-available', (info) => set({ status: 'available', version: info.version }))
  updater.on('update-not-available', () => set({ status: 'idle' }))
  updater.on('download-progress', (p) => set({ status: 'downloading', version: current.version, percent: Math.round(p.percent) }))
  updater.on('update-downloaded', (info) => set({ status: 'ready', version: info.version }))
  updater.on('error', (e) => set({ status: 'error', version: current.version, error: message(e) }))

  const check = () => {
    // Nothing to do while a check or download is under way, or once an update waits to be installed.
    if (current.status === 'checking' || current.status === 'downloading' || current.status === 'ready') return
    try {
      updater.checkForUpdates().catch((e: unknown) => set({ status: 'error', error: message(e) }))
    } catch (e) {
      set({ status: 'error', error: message(e) })
    }
  }

  const installNow = () => {
    if (current.status !== 'ready') return
    try {
      // Not silent, and relaunch Brewse once the new version is in place.
      updater.quitAndInstall(false, true)
    } catch (e) {
      set({ status: 'error', version: current.version, error: message(e) })
    }
  }

  setTimeout(check, FIRST_CHECK_MS).unref()
  setInterval(check, CHECK_EVERY_MS).unref()

  return { check, installNow, state: () => current }
}
