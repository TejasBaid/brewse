import { ipcRenderer } from 'electron'

// Runs in Electron's isolated preload world of every web tab. The DOM is shared with the page, but
// this script's globals are not: the page and the agent (CDP Runtime.evaluate in the main world)
// can't call ipcRenderer, read what we read, or swap out the prototypes we use. Nothing is exposed
// to the main world on purpose. The origin is never sent from here; main takes it from the sender's
// URL, so a page can't claim to be another site.

type Scope = HTMLFormElement | Document

const USERNAME_TYPES = new Set(['text', 'email', 'tel', ''])
const SUBMIT_WORDS = /\b(log\s?in|sign\s?in|sign\s?on|continue|next|submit|enter|go)\b|^\s*(ok|→)\s*$/i
// Read through the isolated world's own prototype, so a page that overrides `value` on an input (or on its prototype in the main world) can't feed us fake values or intercept a fill.
const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!

function visible(el: HTMLElement): boolean {
  if (el.hidden || (el as HTMLInputElement).disabled) return false
  const r = el.getBoundingClientRect()
  if (r.width < 2 || r.height < 2) return false
  const s = getComputedStyle(el)
  return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05
}

function inputs(scope: Scope): HTMLInputElement[] {
  // form.elements also includes inputs placed outside the <form> with form="id".
  const all = scope instanceof HTMLFormElement ? Array.from(scope.elements) : Array.from(scope.querySelectorAll('input'))
  return all.filter((el): el is HTMLInputElement => el instanceof HTMLInputElement)
}

function passwordFields(scope: Scope): HTMLInputElement[] {
  return inputs(scope).filter((el) => el.type === 'password' && visible(el))
}

function autocomplete(el: HTMLInputElement, token: string): boolean {
  return (el.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/).includes(token)
}

function scopeOf(el: Element): Scope {
  return (el as HTMLInputElement).form ?? el.closest('form') ?? document
}

/** The nearest visible text/email/tel input before the password field; failing that, an input marked autocomplete=username (often hidden on the password step of a two-step login). */
function usernameFor(pw: HTMLInputElement): HTMLInputElement | null {
  const candidates = inputs(scopeOf(pw)).filter((el) => USERNAME_TYPES.has(el.type) && el !== pw)
  let best: HTMLInputElement | null = null
  for (const el of candidates) if (pw.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING && visible(el)) best = el
  return best ?? candidates.find((el) => autocomplete(el, 'username')) ?? null
}

/** The field a saved password belongs in: the current-password one if marked, else the first visible password field that isn't a new-password field, else the first visible one. */
function loginField(scope: Scope = document): HTMLInputElement | null {
  const pws = passwordFields(scope)
  return pws.find((el) => autocomplete(el, 'current-password')) ?? pws.find((el) => !autocomplete(el, 'new-password')) ?? pws[0] ?? null
}

/**
 * Which password to save when a form is submitted. Signup and change-password forms have several
 * fields: with two or more new-password fields (new + confirm) the first new one is the password;
 * a current+new pair saves the new one; two unmarked fields that differ are ambiguous (likely a
 * mistyped confirmation the site will reject), so nothing is saved.
 */
function submittedPassword(scope: Scope): HTMLInputElement | null {
  const pws = passwordFields(scope).filter((el) => el.value)
  if (pws.length <= 1) return pws[0] ?? null
  const fresh = pws.filter((el) => autocomplete(el, 'new-password'))
  if (fresh.length >= 2) return fresh[0]
  if (pws.length === 2) {
    if (pws[0].value === pws[1].value) return pws[0]
    return autocomplete(pws[0], 'current-password') || fresh[0] === pws[1] ? pws[1] : null
  }
  // current + new + confirm: the new one is the middle field.
  return pws[1].value === pws[2].value ? pws[1] : null
}

// ---- capture -----------------------------------------------------------------

let lastSent = { key: '', at: 0 }

function capture(scope: Scope): void {
  const pw = submittedPassword(scope)
  if (!pw) return
  const username = usernameFor(pw)?.value.trim() ?? ''
  const password = pw.value
  // A submit usually arrives together with the click or Enter that caused it; report once.
  const key = `${username}\n${password}`
  const now = Date.now()
  if (key === lastSent.key && now - lastSent.at < 2000) return
  lastSent = { key, at: now }
  ipcRenderer.send('page:credentials', { username, password })
}

function submitLike(el: Element): boolean {
  if (el instanceof HTMLInputElement) return el.type === 'submit' || el.type === 'image'
  if (el instanceof HTMLButtonElement) return el.type === 'submit' || SUBMIT_WORDS.test(el.textContent ?? '') || SUBMIT_WORDS.test(el.getAttribute('aria-label') ?? '')
  return SUBMIT_WORDS.test(el.textContent ?? '') || SUBMIT_WORDS.test(el.getAttribute('aria-label') ?? '')
}

/** The smallest ancestor of the button that also holds a password field: its form if it has one, else up to a few levels of plain divs (many SPA logins have no <form>). */
function scopeNear(el: Element): Scope | null {
  const form = (el as HTMLButtonElement).form ?? el.closest('form')
  if (form) return passwordFields(form).length ? form : null
  let node: Element | null = el.parentElement
  for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
    if (node.querySelector('input[type=password]')) return passwordFields(document).some((pw) => node!.contains(pw)) ? document : null
  }
  return null
}

function onSubmit(e: Event): void {
  if (e.target instanceof HTMLFormElement && passwordFields(e.target).length) capture(e.target)
}

function onClick(e: MouseEvent): void {
  if (!(e.target instanceof Element)) return
  const button = e.target.closest('button, input[type=submit], input[type=image], input[type=button], [role=button], a')
  if (!button || !submitLike(button)) return
  const scope = scopeNear(button)
  if (scope) capture(scope)
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Enter' || e.isComposing || !(e.target instanceof Element)) return
  const t = e.target
  // Enter in the password or username field submits most logins; Enter on a focused button is the same as clicking it.
  if (t instanceof HTMLInputElement && (t.type === 'password' || USERNAME_TYPES.has(t.type))) {
    const scope = scopeOf(t)
    if (passwordFields(scope).length) capture(scope)
  } else if (t.matches('button, [role=button]') && submitLike(t)) {
    const scope = scopeNear(t)
    if (scope) capture(scope)
  }
}

// ---- detection ---------------------------------------------------------------

let reported = false
let observer: MutationObserver | null = null
let scanTimer: ReturnType<typeof setTimeout> | null = null

function scan(): void {
  scanTimer = null
  if (reported || !loginField()) return
  reported = true
  // Fills re-detect the fields when they arrive, so the observer has nothing left to do.
  observer?.disconnect()
  ipcRenderer.send('page:login-form', { hasForm: true })
}

/** SPAs mount their login form late and toggle its visibility with classes, so rescans are driven by DOM changes, at most every 300ms. */
function scheduleScan(): void {
  if (!reported && !scanTimer) scanTimer = setTimeout(scan, 300)
}

function start(): void {
  scan()
  if (reported) return
  observer = new MutationObserver(scheduleScan)
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'type'] })
  // Forms revealed by layout alone (a modal sliding in, a lazy stylesheet) produce no mutation.
  addEventListener('load', scheduleScan, { once: true })
}

// ---- fill --------------------------------------------------------------------

function setValue(el: HTMLInputElement, value: string): void {
  el.focus()
  valueSetter.call(el, value)
  // Frameworks (React, Vue) listen for these to update their state; without them the form submits empty.
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function fill(username: string, password: string): void {
  const pw = loginField()
  if (!pw) return
  const user = usernameFor(pw)
  if (user && username && visible(user)) setValue(user, username)
  setValue(pw, password)
}

if (window.top === window && /^https?:$/.test(location.protocol)) {
  // Window capture listeners run before any of the page's own handlers, so we read the fields before a site clears them.
  addEventListener('submit', onSubmit, true)
  addEventListener('click', onClick, true)
  addEventListener('keydown', onKeydown, true)
  ipcRenderer.on('page:fill', (_e, data: unknown) => {
    const { username, password } = (data ?? {}) as { username?: unknown; password?: unknown }
    if (typeof password === 'string' && password) fill(typeof username === 'string' ? username : '', password)
  })
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()
}
