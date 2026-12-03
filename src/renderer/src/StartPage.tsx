import { For, Show, createEffect, createMemo, createResource, createSignal, on, onMount, type JSX } from 'solid-js'
import type { Bookmark, Suggestion } from '../../shared/protocol'
import { bridge, core } from './bridge'
import { LABEL, createSuggestions } from './CommandBar'
import { Icon } from './icons'
import { headlineOf, isPageThread, openTask, sessions, tabs, turnOf, type Session } from './store'

// A new tab. It is for going somewhere, or for asking Brewse to do something,
// so the field comes first. Under it is only what you are likely to want next:
//   Continue            tasks that need you, are working, or finished and are unread
//   Favourites          the sites you bookmarked
//   Frequently visited  the pages you go to, as pictures
// Everything kept about tasks is on the Tasks page; this page does not repeat it.

/** Shown until the first task has been given: the kinds of thing that can be asked. */
const EXAMPLES = ['What are the top stories on Hacker News right now?', 'Compare the three best-reviewed espresso grinders under $200', 'Find a vegetarian dinner recipe with spinach and chickpeas']

function host(url: string | undefined): string {
  try {
    return url ? new URL(url).host.replace(/^www\./, '') : ''
  } catch {
    return ''
  }
}

function greeting(now: number): string {
  const h = new Date(now).getHours()
  if (h < 5) return 'Good night'
  if (h < 12) return 'Good morning'
  if (h < 18) return 'Good afternoon'
  return 'Good evening'
}

function ago(at: number | undefined, now: number): string {
  if (!at) return ''
  const m = Math.floor((now - at) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  return new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })
}

/** A task worth picking up from here, with a word for where it stands. */
function standing(s: Session): { word: string; tone: 'live' | 'needs' | 'ready' | 'bad' | 'quiet' } {
  if (s.status === 'waiting') return { word: turnOf(s) ? 'Your turn' : 'Needs you', tone: 'needs' }
  if (s.status === 'running') return { word: 'Working', tone: 'live' }
  if (s.status === 'error') return { word: 'Failed', tone: 'bad' }
  if (s.unread) return { word: 'Ready', tone: 'ready' }
  return { word: 'Done', tone: 'quiet' }
}

function TaskCard(props: { task: Session; now: number; i: number }): JSX.Element {
  const s = () => props.task
  const state = () => standing(s())
  return (
    <button class="home-task" style={{ '--i': props.i }} classList={{ [`tone-${state().tone}`]: true }} onClick={() => void openTask(s().id)}>
      <span class="home-task-state">
        <span class="dot" />
        {state().word}
      </span>
      <span class="home-task-title">{s().title}</span>
      <span class="home-task-line">{headlineOf(s()) || (s().status === 'running' ? 'Working on it…' : '')}</span>
      <span class="home-task-foot">
        <Show when={s().pageUrl}>
          <span>{host(s().pageUrl)}</span>
          <span class="sep">·</span>
        </Show>
        <span>{ago(s().at, props.now)}</span>
      </span>
    </button>
  )
}

export function StartPage(props: { now: number; private?: boolean }): JSX.Element {
  const [text, setText] = createSignal('')
  const [selected, setSelected] = createSignal(0)
  const suggestions = createSuggestions(text, () => tabs)
  const typing = () => !!text().trim()
  let input!: HTMLInputElement

  // The pages you go to most, and a picture of each from the last time you were there.
  const [recent] = createResource(
    () => !props.private,
    () => core<Suggestion[]>('history.recent', { limit: 8 }).catch(() => [] as Suggestion[]),
  )
  const [pictures] = createResource(
    () => recent()?.map((r) => r.url ?? ''),
    (urls) => (urls.length ? bridge.invoke<Record<string, string>>('app:thumbs', urls).catch(() => ({}) as Record<string, string>) : ({} as Record<string, string>)),
  )
  const [bookmarkTick, setBookmarkTick] = createSignal(0)
  const [favourites] = createResource(
    () => (props.private ? false : bookmarkTick() + 1),
    async () => {
      const list = (await core<Bookmark[]>('bookmarks.list').catch(() => [] as Bookmark[])).slice(0, 8)
      const icons = await Promise.all(list.map((b) => core<string | null>('history.favicon', { url: b.url }).catch(() => null)))
      return list.map((b, i) => ({ ...b, favicon: icons[i] ?? undefined }))
    },
  )
  // Only what is worth picking up: anything that needs you or is working, then what finished and is unread, then today's latest.
  const tasks = createMemo(() => {
    if (props.private) return []
    const all = sessions.list.filter((s) => !isPageThread(s))
    const live = all.filter((s) => s.status === 'running' || s.status === 'waiting' || s.unread)
    const today = new Date(props.now).setHours(0, 0, 0, 0)
    const rest = all.filter((s) => !live.includes(s) && (s.at ?? 0) >= today).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    return [...live, ...rest].slice(0, 3)
  })
  const firstRun = () => !props.private && sessions.list.length === 0

  const focus = () => {
    input.focus()
    input.select()
  }
  onMount(() => {
    focus()
    bridge.on('app:focus-address', focus)
    bridge.on('bookmarks:changed', () => setBookmarkTick((n) => n + 1))
    // Development screenshots: fill the field.
    bridge.on('app:dev-type', (p: { text: string }) => setText(p.text))
  })
  // Coming back to an empty tab puts the keyboard in its field again.
  createEffect(on(() => tabs.activeId, focus, { defer: true }))
  createEffect(() => {
    suggestions()
    setSelected(0)
  })

  const submit = (s: Suggestion | undefined) => {
    if (!s) return
    if (props.private && s.kind === 'ask') return
    const blank = tabs.activeId
    setText('')
    void bridge.invoke('overlay:submit', { kind: s.kind, text: s.title, url: s.kind === 'history' ? s.url : undefined, tabId: s.tabId, mode: 'address' })
    // Going to a tab that is already open leaves nothing for this one to do.
    if (s.kind === 'tab' && blank) void bridge.invoke('tabs:close', blank)
  }
  const go = (url: string) => submit({ kind: 'history', title: url, url })
  const shown = () => (props.private ? suggestions().filter((s) => s.kind !== 'ask') : suggestions())

  const today = () => new Date(props.now).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })

  return (
    <div class="home" classList={{ private: !!props.private }}>
      <div class="home-col">
        <header class="home-head">
          <h1 class="home-greet">{props.private ? 'Private window' : greeting(props.now)}</h1>
          <span class="home-date">{props.private ? 'Nothing you do here is kept: no history, no cookies once the window closes, no tasks.' : today()}</span>
        </header>

        <div class="home-box" classList={{ open: typing() }}>
          <div class="home-field">
            <Icon.search />
            <input
              ref={input}
              class="home-input"
              spellcheck={false}
              aria-label={props.private ? 'Search or enter an address' : 'Search, enter an address, or ask Brewse'}
              placeholder={props.private ? 'Search or enter an address' : 'Search, go to a site, or ask Brewse to do something'}
              value={text()}
              onInput={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                const list = shown()
                if (e.key === 'Escape') setText('')
                else if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSelected(Math.min(list.length - 1, selected() + 1))
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSelected(Math.max(0, selected() - 1))
                } else if (e.key === 'Enter' && !e.isComposing) {
                  e.preventDefault()
                  if (!typing()) return
                  if (e.metaKey && !props.private) submit({ kind: 'ask', title: text().trim() })
                  else submit(list[selected()])
                }
              }}
            />
            <Show when={!typing() && !props.private}>
              <span class="home-keys">
                <kbd>↵</kbd> go <kbd>⌘↵</kbd> ask
              </span>
            </Show>
          </div>
          {/* While typing: what the text could mean, the likeliest first. */}
          <Show when={typing()}>
            <div class="home-list" role="listbox">
              <For each={shown()}>
                {(s, i) => (
                  <div class="home-row" role="option" aria-selected={selected() === i()} classList={{ selected: selected() === i(), ask: s.kind === 'ask' }} onMouseEnter={() => setSelected(i())} onMouseDown={(e) => (e.preventDefault(), submit(s))}>
                    <span class="home-row-mark">{s.kind === 'ask' ? <Icon.spark /> : s.kind === 'history' ? <Icon.clock /> : s.kind === 'tab' ? <Icon.arrow /> : <Icon.globe />}</span>
                    <span class="home-row-title">{s.title}</span>
                    <span class="home-row-detail">{s.kind === 'history' ? (s.detail ?? s.url?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')) : LABEL[s.kind]}</span>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>

        <Show when={!typing()}>
          <Show when={firstRun()}>
            <div class="home-examples">
              <For each={EXAMPLES}>
                {(example) => (
                  <button
                    class="home-chip"
                    onClick={() => {
                      setText(example)
                      focus()
                    }}
                  >
                    {example}
                  </button>
                )}
              </For>
            </div>
          </Show>

          <Show when={tasks().length > 0}>
            <section class="home-section">
              <div class="home-label">
                <span>Continue</span>
                <button class="text-btn" onClick={() => bridge.invoke('app:tasks')}>
                  All tasks
                </button>
              </div>
              <div class="home-tasks">
                <For each={tasks()}>{(task, i) => <TaskCard task={task} now={props.now} i={i()} />}</For>
              </div>
            </section>
          </Show>

          <Show when={(favourites() ?? []).length > 0}>
            <section class="home-section">
              <div class="home-label">
                <span>Favourites</span>
                <button class="text-btn" onClick={() => bridge.invoke('app:library', 'bookmarks')}>
                  All bookmarks
                </button>
              </div>
              <div class="home-favs">
                <For each={favourites()}>
                  {(b, i) => (
                    <button class="home-fav" style={{ '--i': i() }} title={b.url} onClick={() => go(b.url)}>
                      <span class="home-fav-icon">
                        <Show when={b.favicon} fallback={<span>{(host(b.url)[0] ?? '').toUpperCase()}</span>}>
                          <img src={b.favicon} alt="" draggable={false} />
                        </Show>
                      </span>
                      <span class="home-fav-name">{b.title || host(b.url)}</span>
                    </button>
                  )}
                </For>
              </div>
            </section>
          </Show>

          <Show when={(recent() ?? []).length > 0}>
            <section class="home-section">
              <div class="home-label">
                <span>Frequently visited</span>
                <button class="text-btn" onClick={() => bridge.invoke('app:library', 'history')}>
                  History
                </button>
              </div>
              <div class="home-grid">
                <For each={recent()}>
                  {(page, i) => (
                    <button class="home-card" style={{ '--i': i() }} title={page.url} onClick={() => submit(page)}>
                      <div class="home-thumb" classList={{ blank: !pictures()?.[page.url ?? ''] }} style={pictures()?.[page.url ?? ''] ? { 'background-image': `url("${pictures()![page.url ?? '']}")` } : undefined}>
                        <Show when={!pictures()?.[page.url ?? '']}>
                          <span>{(host(page.url)[0] ?? '').toUpperCase()}</span>
                        </Show>
                      </div>
                      <div class="home-card-meta">
                        <span class="home-card-icon">
                          <Show when={page.favicon} fallback={<span>{(host(page.url)[0] ?? '').toUpperCase()}</span>}>
                            <img src={page.favicon} alt="" draggable={false} />
                          </Show>
                        </span>
                        <span class="home-card-text">
                          <span class="home-card-title">{page.title}</span>
                          <span class="home-card-host">{host(page.url)}</span>
                        </span>
                      </div>
                    </button>
                  )}
                </For>
              </div>
            </section>
          </Show>
        </Show>
      </div>
      <footer class="home-foot">
        <button class="text-btn" onClick={() => bridge.invoke('app:library', 'history')}>
          History
        </button>
        <button class="text-btn" onClick={() => bridge.invoke('app:library', 'bookmarks')}>
          Bookmarks
        </button>
        <button class="text-btn" onClick={() => bridge.invoke('app:library', 'downloads')}>
          Downloads
        </button>
        <span class="home-foot-gap" />
        <button class="text-btn" onClick={() => bridge.invoke('app:settings')}>
          Settings
        </button>
      </footer>
    </div>
  )
}
