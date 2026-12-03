import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { app, crashReporter } from 'electron'

// What went wrong is written to a log in the profile (two files of 2 MB,
// rotated), so a report from a user can be looked into. Crash reports are
// kept on this Mac and sent only if the user turned that on and a server is
// configured (BREWSE_CRASH_URL, e.g. a Sentry minidump endpoint).

const LIMIT = 2 * 1024 * 1024
let file = ''

export function startLogging(userData: string, opts: { sendCrashes: boolean }): void {
  const dir = join(userData, 'logs')
  mkdirSync(dir, { recursive: true })
  file = join(dir, 'brewse.log')
  app.setAppLogsPath(dir)
  const submitURL = process.env['BREWSE_CRASH_URL'] ?? ''
  crashReporter.start({ submitURL, uploadToServer: opts.sendCrashes && !!submitURL, compress: true, productName: 'Brewse', globalExtra: { version: app.getVersion() } })

  for (const level of ['error', 'warn'] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      original(...args)
      write(level, args)
    }
  }
  process.on('uncaughtException', (e) => write('fatal', [e.stack ?? String(e)]))
  process.on('unhandledRejection', (e) => write('error', ['unhandled rejection:', e instanceof Error ? (e.stack ?? e.message) : String(e)]))
  app.on('render-process-gone', (_e, wc, details) => write('error', [`renderer gone (${details.reason}, ${details.exitCode}) for ${wc.getType()}`]))
  app.on('child-process-gone', (_e, details) => write('error', [`child process gone: ${details.type} ${details.name ?? ''} (${details.reason}, ${details.exitCode})`]))
  write('info', [`started ${app.getVersion()} on ${process.platform} ${process.getSystemVersion()}, Electron ${process.versions.electron}`])
}

export function logPath(): string {
  return file
}

export function write(level: string, args: unknown[]): void {
  if (!file) return
  try {
    if (existsSync(file) && statSync(file).size > LIMIT) renameSync(file, `${file}.1`)
    // Addresses can say a lot about someone; only their host is logged.
    const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? (a.stack ?? a.message) : JSON.stringify(a))).join(' ').replace(/(https?:\/\/[^/\s"']+)[^\s"']*/g, '$1/…')
    appendFileSync(file, `${new Date().toISOString()} ${level} ${text.slice(0, 4000)}\n`)
  } catch {}
}
