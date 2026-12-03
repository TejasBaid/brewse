// Brewse's own pages, shown in a tab when a page cannot be: a network error, a
// certificate that cannot be trusted, a site on a Safe Browsing list, a page
// that crashed. Network and certificate errors are written into Chromium's own
// error document, which keeps the failed address, so back, forward and reload
// behave as they would for the site itself. The unsafe and crashed pages are
// served under brewse://, a separate origin the site's scripts cannot reach.

/** Load errors that are not failures worth a page: the user stopped it, or a download took over. */
export const IGNORED_ERRORS = new Set([-3 /* ABORTED */, -27 /* BLOCKED_BY_RESPONSE (handled by the page) */])

/** Chromium's certificate errors are numbered -200 to -299. */
export const isCertError = (code: number) => code <= -200 && code > -300

/** The page a Brewse warning page stands for, which is the address the window shows for it. */
export function internalTarget(url: string): string | null {
  if (!url.startsWith('brewse://warning/')) return null
  try {
    return new URL(url).searchParams.get('u')
  } catch {
    return null
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

const STYLE = `
  :root { color-scheme: light dark; --ink: #1d1d1f; --ink-2: #6e6e73; --bg: #fff; --line: rgba(0,0,0,.1); --bad: #b3261e; --btn: #1d1d1f; --btn-ink: #fff; }
  @media (prefers-color-scheme: dark) { :root { --ink: #f5f5f7; --ink-2: #a1a1a6; --bg: #111112; --line: rgba(255,255,255,.12); --bad: #f08a80; --btn: #f5f5f7; --btn-ink: #111; } }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font: 15px/1.5 -apple-system, 'SF Pro Text', 'Helvetica Neue', sans-serif; -webkit-font-smoothing: antialiased; }
  main { max-width: 560px; margin: 0 auto; padding: 18vh 32px 64px; }
  .mark { width: 40px; height: 40px; border-radius: 10px; display: grid; place-items: center; font-size: 20px; margin-bottom: 28px; background: var(--line); }
  .mark.bad { background: color-mix(in srgb, var(--bad) 16%, transparent); color: var(--bad); }
  h1 { font-size: 26px; line-height: 1.2; font-weight: 600; letter-spacing: -.02em; margin: 0 0 12px; }
  p { margin: 0 0 12px; color: var(--ink-2); }
  code { font: 12px 'SF Mono', ui-monospace, Menlo, monospace; color: var(--ink-2); }
  .host { color: var(--ink); font-weight: 500; }
  .actions { display: flex; gap: 10px; margin-top: 28px; align-items: center; }
  button { font: inherit; font-size: 14px; border: 0; border-radius: 8px; padding: 8px 16px; background: var(--btn); color: var(--btn-ink); cursor: default; }
  button.quiet { background: none; color: var(--ink-2); padding: 8px 4px; }
  button.quiet:hover { color: var(--ink); }
  details { margin-top: 36px; border-top: 1px solid var(--line); padding-top: 16px; color: var(--ink-2); font-size: 13px; }
  summary { cursor: default; }
`

function shell(body: string): string {
  return `<head><meta charset="utf-8"><title>${''}</title><style>${STYLE}</style></head><body><main>${body}</main></body>`
}

/** What a network error code means, in words. */
function explainNetwork(code: number | undefined, detail: string): { title: string; text: string } {
  switch (code) {
    case -105:
    case -137:
      return { title: 'This site can’t be found', text: 'The address may be mistyped, or the site may no longer exist.' }
    case -106:
      return { title: 'You’re offline', text: 'Check your internet connection, then try again.' }
    case -102:
      return { title: 'This site refused to connect', text: 'The site is up but turned the connection away.' }
    case -7:
    case -118:
      return { title: 'This site took too long to respond', text: 'It may be busy or down. Try again in a moment.' }
    case -101:
    case -100:
    case -21:
      return { title: 'The connection was interrupted', text: 'The network changed or dropped while the page was loading.' }
    case -310:
      return { title: 'This page redirects too many times', text: 'Clearing the site’s cookies sometimes fixes this.' }
    default:
      return { title: 'This page can’t be opened', text: detail ? `The browser said: ${detail}.` : 'Something went wrong loading it.' }
  }
}

/**
 * A page to write into Chromium's error document. Buttons are wired by the script, since that document
 * forbids inline handlers. A warning's buttons speak to the window through the console, with the
 * warning's one-time word: Chromium will not navigate away from its own error page, and a site can
 * never learn the word, so it cannot press the button for you.
 */
export function errorPage(p: { kind: 'network' | 'cert'; url: string; detail: string; code?: number; nonce?: string }): { html: string; script: string } {
  const host = escape(hostOf(p.url))
  if (p.kind === 'cert') {
    const html = shell(`
      <div class="mark bad">!</div>
      <h1>This connection isn’t private</h1>
      <p>Someone may be pretending to be <span class="host">${host}</span> to steal what you send it, such as passwords or card numbers. The site’s certificate could not be trusted.</p>
      <div class="actions"><button id="back">Go back</button></div>
      <details><summary>Details</summary><p><code>${escape(p.detail)}</code></p><p>If you know this site, and that its certificate is expected to fail (a device on your own network, say), you can go on.</p><button class="quiet" id="proceed">Visit ${host} anyway</button></details>`)
    const nonce = encodeURIComponent(p.nonce ?? '')
    const script = `
      document.getElementById('back').addEventListener('click', () => console.log('brewse:action:back:${nonce}'));
      document.getElementById('proceed').addEventListener('click', () => console.log('brewse:action:proceed:${nonce}'));
      document.title = 'Privacy error';`
    return { html, script }
  }
  const { title, text } = explainNetwork(p.code, p.detail)
  const html = shell(`
    <div class="mark">↻</div>
    <h1>${escape(title)}</h1>
    <p><span class="host">${host}</span></p>
    <p>${escape(text)}</p>
    <div class="actions"><button id="retry">Try again</button></div>
    <details><summary>Details</summary><p><code>${escape(p.detail)}${p.code !== undefined ? ` (${p.code})` : ''}</code></p></details>`)
  const script = `
    document.getElementById('retry').addEventListener('click', () => location.reload());
    document.title = ${JSON.stringify(hostOf(p.url))};
    window.addEventListener('online', () => location.reload());`
  return { html, script }
}

const THREATS: Record<string, { title: string; text: string }> = {
  SOCIAL_ENGINEERING: { title: 'Deceptive site ahead', text: 'This site may try to trick you into doing something dangerous, like giving away a password or card number, or installing software.' },
  MALWARE: { title: 'This site may harm your computer', text: 'It is known to install harmful software that can steal or delete your information.' },
  UNWANTED_SOFTWARE: { title: 'This site may install unwanted software', text: 'It is known to offer programs that change your browser or computer in ways you did not ask for.' },
  POTENTIALLY_HARMFUL_APPLICATION: { title: 'This site may harm your device', text: 'It is known to offer harmful applications.' },
}

/** Serve one of Brewse's own pages for the brewse: scheme. Only warning pages exist; anything else is not found. */
export function servePage(request: Request): Response {
  const url = new URL(request.url)
  const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" } })
  if (url.hostname !== 'warning') return new Response('Not found', { status: 404 })
  const asked = url.searchParams.get('u') ?? ''
  // Only a web address is ever offered as the way back; anything else could be made to run script here.
  const target = /^https?:\/\//i.test(asked) ? asked : 'about:blank'
  const host = escape(hostOf(target))
  if (url.pathname === '/unsafe') {
    const threat = THREATS[url.searchParams.get('t') ?? ''] ?? THREATS.SOCIAL_ENGINEERING
    const nonce = encodeURIComponent(url.searchParams.get('nonce') ?? '')
    return html(`<!doctype html><html>${shell(`
      <div class="mark bad">!</div>
      <h1>${escape(threat.title)}</h1>
      <p><span class="host">${host}</span></p>
      <p>${escape(threat.text)}</p>
      <div class="actions"><button onclick="console.log('brewse:action:back:${nonce}')">Back to safety</button></div>
      <details><summary>Details</summary><p>Google Safe Browsing lists this address. If you understand the risk, you can visit it.</p><button class="quiet" onclick="console.log('brewse:action:proceed:${nonce}')">Visit this unsafe site</button></details>`).replace('<title></title>', `<title>${escape(threat.title)}</title>`)}</html>`)
  }
  if (url.pathname === '/crashed') {
    return html(`<!doctype html><html>${shell(`
      <div class="mark">:(</div>
      <h1>This page stopped working</h1>
      <p><span class="host">${host}</span></p>
      <p>It may have run out of memory, or hit a bug. Reloading usually brings it back.</p>
      <div class="actions"><button onclick="location.href=${escape(JSON.stringify(target))}">Reload</button></div>`).replace('<title></title>', '<title>Page crashed</title>')}</html>`)
  }
  return new Response('Not found', { status: 404 })
}
