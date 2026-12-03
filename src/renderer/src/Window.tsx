import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount, type JSX } from 'solid-js'
import type { DownloadInfo, FindState, PasswordOffer, PermissionPrompt, SitePermission, TabInfo, WindowInfo } from '../../shared/protocol'
import { bridge } from './bridge'
import { Conversation } from './Conversation'
import { Icon } from './icons'
import { Library } from './Library'
import { Settings } from './Settings'
import { StartPage } from './StartPage'
import { TaskLog } from './TaskLog'
import { TasksPage } from './Tasks'
import {
  activeTab,
  ask,
  closeTask,
  currentSession,
  foldTask,
  homeOf,
  initAgent,
  initShell,
  isPageThread,
  laneTasks,
  layout,
  loadTasks,
  markSeen,
  opening,
  openTask,
  panelOpenOn,
  pagesOf,
  pinTask,
  pinTile,
  restPages,
  retireTask,
  sessions,
  setComposerFocus,
  setSessions,
  stop,
  tabs,
  taskPeeks,
  threadFor,
  turnOf,
  urgency,
  wantPanel,
  withSession,
  workerOfTab,
  type Session,
} from './store'

// The window. There is no sidebar: the page gets the full width, and everything
// else is one line of words across the top.
//   left    your tabs. The one you are on shows its address; the others are names.
//   middle  whatever the window needs to tell you about the page: find, a site
//           asking for the camera, a password to save. Otherwise empty, and the
//           place the window is moved by.
//   right   your tasks, most urgent first, then the views: Tabs, Tasks, Ask.
// Choosing a tab shows a page. Choosing a task shows its conversation, with the
// pages it is working in live beside it.

const PANEL = 400
const inTask = () => layout().mode === 'chat'
const inOverview = () => layout().mode === 'overview'
const inTasks = () => layout().mode === 'tasks'
/** Tasks shown in the row besides those that need you or are working, which are always shown. */
const TASKS_SHOWN = 3
const URGENT_SHOWN = 5
/** A finished task you have seen leaves the row this long after, unless you kept it there. */
const SETTLE_MS = 10 * 60_000
/** A finished task's pages go to sleep this long after, to give back their memory. */
const REST_MS = 90_000

const [winInfo, setWinInfo] = createSignal<WindowInfo>({ id: 0, private: false, profile: 'default' })
const [profileName, setProfileName] = createSignal<string | undefined>()
export const isPrivateWindow = () => winInfo().private

function host(url: string): string {
  try {
    const u = new URL(url)
    return u.protocol === 'about:' ? '' : u.host.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** The path as readable segments: `essays / a-prairie-enthusiast`. */
function pathParts(url: string): string[] {
  try {
    return new URL(url).pathname
      .split('/')
      .filter(Boolean)
      .slice(0, 3)
      .map((p) => {
        try {
          return decodeURIComponent(p)
        } catch {
          return p
        }
      })
  } catch {
    return []
  }
}

function ago(at: number | undefined, now: number): string {
  if (!at) return ''
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

/** One word for where a task stands. */
function taskState(t: Session, now: number): { word: string; live?: boolean; strong?: boolean; bad?: boolean } {
  if (t.status === 'running') return { word: 'working', live: true }
  if (t.status === 'waiting') return { word: turnOf(t) ? 'your turn' : 'needs you', strong: true }
  if (t.status === 'error') return { word: 'failed', bad: true }
  if (t.unread) return { word: 'ready', live: true }
  return { word: ago(t.at, now) }
}

/** Close, minimise and full screen. Drawn here, not by macOS, so they are always coloured. */
function WindowButtons(): JSX.Element {
  const act = (action: 'close' | 'minimize' | 'zoom') => () => void bridge.invoke('app:window', action)
  return (
    <div class="lights">
      <button class="light light-close" aria-label="Close window" onClick={act('close')}>
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3.6 3.6l4.8 4.8M8.4 3.6L3.6 8.4" />
        </svg>
      </button>
      <button class="light light-min" aria-label="Minimise window" onClick={act('minimize')}>
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2.8 6h6.4" />
        </svg>
      </button>
      <button class="light light-zoom" aria-label="Full screen" onClick={act('zoom')}>
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M6 2.8v6.4M2.8 6h6.4" />
        </svg>
      </button>
    </div>
  )
}

const isBlank = (url: string) => !url || url === 'about:blank'

/** Edit the address of the tab in view, in place: the field opens over the tab's word. */
function editAddress(): void {
  const word = document.querySelector('.word.tab.current')?.getBoundingClientRect()
  const anchor = word
    ? {
        x: Math.round(word.left),
        y: Math.round(word.top),
        width: Math.round(word.width),
        height: Math.round(word.height),
      }
    : undefined
  void bridge.invoke('overlay:open', { mode: 'address', anchor })
}

export function Favicon(props: { tab: { favicon?: string; url: string; loading?: boolean } }): JSX.Element {
  const [failed, setFailed] = createSignal(false)
  createEffect(() => {
    props.tab.favicon
    setFailed(false)
  })
  return (
    <span class="favicon" classList={{ loading: !!props.tab.loading }}>
      <Show when={props.tab.favicon && !failed()} fallback={<span class="favicon-blank">{(host(props.tab.url)[0] ?? '').toUpperCase()}</span>}>
        <img src={props.tab.favicon} alt="" draggable={false} onError={() => setFailed(true)} />
      </Show>
    </span>
  )
}

/** The tab being dragged along the row, to put it somewhere else. */
const [dragging, setDragging] = createSignal<string | null>(null)

/**
 * A tab, as a word in the toolbar. The tab you are on is written out as its
 * address, and clicking it edits that address. The others are short names;
 * clicking one goes there. Clicking a tab always only goes to it: the
 * conversation beside it opens if it was open there before, or if it needs you.
 */
function TabWord(props: { tab: TabInfo; index: number }): JSX.Element {
  const current = () => layout().mode === 'browse' && props.tab.id === tabs.activeId
  const domain = () => host(props.tab.url)
  // What you asked on a page stays with its tab, and the tab says where that stands.
  const thread = () => threadFor(props.tab.id)
  const pending = () => {
    const t = thread()
    return t && (t.status === 'running' || t.status === 'waiting' || t.unread) ? taskState(t, 0) : undefined
  }
  const [over, setOver] = createSignal(false)
  return (
    <div
      class="word tab"
      role="tab"
      tabIndex={current() ? 0 : -1}
      aria-selected={current()}
      aria-label={props.tab.title || domain() || 'New tab'}
      classList={{
        current: current(),
        asleep: !!props.tab.asleep,
        busy: !!props.tab.busy,
        pinned: !!props.tab.pinned,
        private: !!props.tab.private,
        'drop-before': over() && dragging() !== props.tab.id,
        dragging: dragging() === props.tab.id,
      }}
      title={current() ? 'Edit address (⌘L)' : props.tab.title}
      draggable={props.tab.owner === 'user'}
      onDragStart={(e) => {
        setDragging(props.tab.id)
        e.dataTransfer?.setData('text/plain', props.tab.id)
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
      }}
      onDragEnd={() => setDragging(null)}
      onDragOver={(e) => {
        if (!dragging()) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        const id = dragging()
        setDragging(null)
        if (id && id !== props.tab.id) void bridge.invoke('tabs:move', { id, to: tabs.tabs.findIndex((t) => t.id === props.tab.id) })
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          if (current()) editAddress()
          else void bridge.invoke('tabs:activate', props.tab.id)
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          const words = [...document.querySelectorAll<HTMLElement>('.word.tab')]
          const i = words.indexOf(e.currentTarget)
          words[(i + (e.key === 'ArrowRight' ? 1 : -1) + words.length) % words.length]?.focus()
        }
      }}
      onMouseDown={(e) => {
        if (e.button === 1) void bridge.invoke('tabs:close', props.tab.id)
        else if (e.button !== 0) return
        else if (current()) editAddress()
        else void bridge.invoke('tabs:activate', props.tab.id)
      }}
    >
      <Show when={!isBlank(props.tab.url)}>
        <Favicon tab={props.tab} />
      </Show>
      <Show when={!props.tab.pinned}>
        <span class="word-text">
          <Show when={current() && domain()} fallback={isBlank(props.tab.url) ? 'New tab' : props.tab.title || domain() || 'New tab'}>
            <span class="url-host">{domain()}</span>
            <For each={pathParts(props.tab.url)}>
              {(p) => (
                <>
                  <span class="url-sep"> / </span>
                  <span class="url-part">{p}</span>
                </>
              )}
            </For>
          </Show>
        </span>
      </Show>
      <Show when={props.tab.audible || props.tab.muted}>
        <button
          class="word-audio"
          aria-label={props.tab.muted ? 'Unmute tab' : 'Mute tab'}
          title={props.tab.muted ? 'Unmute' : 'Mute'}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            void bridge.invoke('tabs:mute', { id: props.tab.id, muted: !props.tab.muted })
          }}
        >
          <Show when={props.tab.muted} fallback={<Icon.speaker />}>
            <Icon.muted />
          </Show>
        </button>
      </Show>
      <Show when={pending()}>
        <span
          class="row-meta"
          classList={{
            live: !!pending()!.live,
            pulse: thread()!.status === 'running',
            strong: !!pending()!.strong,
          }}
        >
          {pending()!.word}
        </span>
      </Show>
      <Show when={!props.tab.pinned}>
        <button
          class="word-x"
          aria-label="Close tab"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            void bridge.invoke('tabs:close', props.tab.id)
          }}
        >
          <Icon.close />
        </button>
      </Show>
    </div>
  )
}

/** A task, as a word in the toolbar: what was asked, and where it stands. */
function TaskWord(props: { task: Session; now: number }): JSX.Element {
  const t = () => props.task
  const state = () => taskState(t(), props.now)
  const current = () => sessions.current === t().id && inTask()
  return (
    <div
      class="word task"
      role="button"
      tabIndex={0}
      classList={{ current: current(), unread: !!t().unread, settled: urgency(t()) >= 4 }}
      title={t().title}
      // Choosing the task you are already in goes back to the page you came from.
      onClick={() => (current() ? void bridge.invoke('layout:set', { mode: 'browse', peek: null }) : openTask(t().id))}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), openTask(t().id))}
    >
      <span class="word-text">{t().title}</span>
      <span
        class="row-meta"
        classList={{
          live: !!state().live,
          pulse: t().status === 'running',
          strong: !!state().strong,
          bad: !!state().bad,
        }}
      >
        {state().word}
      </span>
      <button
        class="word-x"
        aria-label="Close task"
        title={t().status === 'running' ? 'Stop and close this task. It stays on the Tasks page.' : 'Close this task. It stays on the Tasks page.'}
        onClick={(e) => {
          e.stopPropagation()
          if (current()) void bridge.invoke('layout:set', { mode: 'browse', peek: null })
          closeTask(t().id)
        }}
      >
        <Icon.close />
      </button>
    </div>
  )
}

// ---- what the window tells you about the page in view ----------------------------------

const PERMISSION_WORDS: Record<SitePermission, string> = {
  media: 'use your camera and microphone',
  camera: 'use your camera',
  microphone: 'use your microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'see what you copy',
  midi: 'use your MIDI devices',
  'display-capture': 'share your screen',
  'idle-detection': 'know when you are away',
  'storage-access': 'use its cookies on other sites',
  'window-management': 'manage windows on your screens',
}

const [prompts, setPrompts] = createSignal<PermissionPrompt[]>([])
const [offers, setOffers] = createSignal<PasswordOffer[]>([])
const [find, setFind] = createSignal<FindState>({ open: false, text: '', matches: 0, active: 0 })
const [toast, setToast] = createSignal<string | null>(null)
let toastTimer: ReturnType<typeof setTimeout> | undefined
export function showToast(text: string): void {
  clearTimeout(toastTimer)
  setToast(text)
  toastTimer = setTimeout(() => setToast(null), 2600)
}

function FindBar(): JSX.Element {
  let input!: HTMLInputElement
  onMount(() => queueMicrotask(() => input?.focus()))
  const close = () => {
    void bridge.invoke('find:stop')
    setFind({ open: false, text: '', matches: 0, active: 0 })
    void bridge.invoke('tabs:activate', tabs.activeId)
  }
  const query = (text: string, opts: { forward?: boolean; findNext?: boolean } = {}) => {
    setFind({ ...find(), text })
    void bridge.invoke('find:query', { text, ...opts })
  }
  return (
    <div class="notice find" role="search">
      <Icon.search />
      <input
        ref={input}
        class="find-input"
        spellcheck={false}
        placeholder="Find on page"
        aria-label="Find on page"
        value={find().text}
        onInput={(e) => query(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close()
          else if (e.key === 'Enter') query(find().text, { forward: !e.shiftKey, findNext: true })
        }}
      />
      <span class="find-count">{find().text ? (find().matches ? `${find().active} of ${find().matches}` : 'No matches') : ''}</span>
      <button class="icon-btn small" aria-label="Previous match" disabled={!find().matches} onClick={() => query(find().text, { forward: false, findNext: true })}>
        <Icon.up />
      </button>
      <button class="icon-btn small" aria-label="Next match" disabled={!find().matches} onClick={() => query(find().text, { forward: true, findNext: true })}>
        <Icon.downChevron />
      </button>
      <button class="text-btn" onClick={close}>
        Done
      </button>
    </div>
  )
}

/** The middle of the row: one thing at a time, the most pressing first. */
function Notice(): JSX.Element {
  const prompt = () => prompts().find((p) => p.tab === tabs.activeId)
  const offer = () => offers().find((o) => o.tab === tabs.activeId && layout().mode === 'browse')
  const answer = (allow: boolean, remember: boolean) => {
    const p = prompt()
    if (!p) return
    setPrompts(prompts().filter((x) => x.id !== p.id))
    void bridge.invoke('perm:answer', { id: p.id, allow, remember })
  }
  const dropOffer = (o: PasswordOffer) => setOffers(offers().filter((x) => x !== o))
  return (
    <Show when={!(find().open && layout().mode === 'browse')} fallback={<FindBar />}>
      <Show when={prompt()}>
        {(p) => (
          <div class="notice ask" role="alertdialog" aria-label="Permission request">
            <span class="notice-text">
              <b>{host(p().origin)}</b> wants to {PERMISSION_WORDS[p().permission]}
            </span>
            <button class="text-btn" onClick={() => answer(false, true)}>
              Block
            </button>
            <button class="text-btn" title="Only this time" onClick={() => answer(true, false)}>
              Once
            </button>
            <button class="pill" onClick={() => answer(true, true)}>
              Allow
            </button>
          </div>
        )}
      </Show>
      <Show when={!prompt() && offer()}>
        {(o) => (
          <Show
            when={o().kind === 'save'}
            fallback={
              <div class="notice">
                <Icon.key />
                <span class="notice-text">Sign in as</span>
                <For each={o().logins ?? []}>
                  {(l) => (
                    <button
                      class="pill quiet"
                      onClick={() => {
                        void bridge.invoke('pw:fill', { tab: o().tab, id: l.id })
                        dropOffer(o())
                      }}
                    >
                      {l.username || 'saved login'}
                    </button>
                  )}
                </For>
                <button class="icon-btn small" aria-label="Dismiss" onClick={() => dropOffer(o())}>
                  <Icon.close />
                </button>
              </div>
            }
          >
            <div class="notice ask">
              <Icon.key />
              <span class="notice-text">
                Save the password{o().username ? ` for ${o().username}` : ''} on <b>{host(o().origin)}</b>?
              </span>
              <button
                class="text-btn"
                onClick={() => {
                  void bridge.invoke('pw:never', { tab: o().tab })
                  dropOffer(o())
                }}
              >
                Never
              </button>
              <button
                class="text-btn"
                onClick={() => {
                  void bridge.invoke('pw:dismiss', { tab: o().tab })
                  dropOffer(o())
                }}
              >
                Not now
              </button>
              <button
                class="pill"
                onClick={() => {
                  void bridge.invoke('pw:save', { tab: o().tab }).then(() => showToast('Password saved'))
                  dropOffer(o())
                }}
              >
                Save
              </button>
            </div>
          </Show>
        )}
      </Show>
      <Show when={!prompt() && !offer() && toast()}>
        <div class="notice toast" role="status">
          {toast()}
        </div>
      </Show>
    </Show>
  )
}

/** Downloads: a mark in the row while any are recent, with how far the running ones have got. */
function DownloadsButton(): JSX.Element {
  const [list, setList] = createSignal<DownloadInfo[]>([])
  onMount(() => {
    void bridge.invoke<DownloadInfo[]>('downloads:list').then(setList)
    bridge.on('downloads:state', setList)
    bridge.on('downloads:started', () => showToast('Downloading…'))
  })
  const active = () => list().filter((d) => d.state === 'progressing' || d.state === 'paused' || d.state === 'dangerous')
  const recent = () => list().filter((d) => Date.now() - d.started < 3_600_000)
  const progress = () => {
    const a = active().filter((d) => d.total > 0)
    if (!a.length) return null
    return a.reduce((n, d) => n + d.received, 0) / a.reduce((n, d) => n + d.total, 0)
  }
  return (
    <Show when={active().length || recent().length}>
      <button class="icon-btn downloads" classList={{ live: active().length > 0, warn: active().some((d) => d.state === 'dangerous') }} aria-label={`Downloads${active().length ? `, ${active().length} in progress` : ''}`} title="Downloads" onClick={() => bridge.invoke('app:library', 'downloads')}>
        <Icon.down />
        <Show when={progress() !== null}>
          <svg class="ring" viewBox="0 0 20 20" aria-hidden="true">
            <circle cx="10" cy="10" r="8.5" pathLength="100" stroke-dasharray={`${Math.round((progress() ?? 0) * 100)} 100`} />
          </svg>
        </Show>
      </button>
    </Show>
  )
}

function Toolbar(props: { now: number }): JSX.Element {
  const tab = activeTab
  const userTabs = createMemo(() => tabs.tabs.filter((t) => t.owner === 'user'))
  // Pages the agent has that belong in the row: those of a coding session over MCP (they have no task here),
  // one the user is asked to do something on, and one the user is looking at.
  const lentTabs = createMemo(() =>
    tabs.tabs.filter((t) => {
      if (t.owner !== 'agent') return false
      const task = sessions.list.find((s) => s.id === t.session)
      return !task || turnOf(task)?.tab === t.id || (layout().mode === 'browse' && t.id === tabs.activeId)
    }),
  )
  const lane = createMemo(() => laneTasks())
  const shownTasks = createMemo(() => {
    // Everything that needs you or is working is shown, then the newest of the rest, and the task you are in.
    const all = lane()
    const urgent = all.filter((s) => urgency(s) <= 1).slice(0, URGENT_SHOWN)
    const rest = all.filter((s) => !urgent.includes(s)).slice(0, Math.max(0, TASKS_SHOWN - urgent.length))
    const current = all.find((s) => s.id === sessions.current && inTask())
    const shown = [...urgent, ...rest]
    if (current && !shown.includes(current)) shown.unshift(current)
    return shown
  })
  const hidden = () => lane().length - shownTasks().length
  const browsing = () => layout().mode === 'browse'

  return (
    <div class="toolbar" role="toolbar" aria-label="Brewse">
      <WindowButtons />
      <button class="icon-btn" aria-label="Back" disabled={!browsing() || !tab()?.canGoBack} onClick={() => bridge.invoke('tabs:back')}>
        <Icon.back />
      </button>
      <button class="icon-btn" aria-label="Forward" disabled={!browsing() || !tab()?.canGoForward} onClick={() => bridge.invoke('tabs:forward')}>
        <Icon.forward />
      </button>
      <button class="icon-btn" aria-label={tab()?.loading ? 'Stop' : 'Reload'} disabled={!browsing() || !tab()} onClick={() => bridge.invoke(tab()?.loading ? 'tabs:stop' : 'tabs:reload')}>
        <Show when={browsing() && tab()?.loading} fallback={<Icon.reload />}>
          <Icon.stop />
        </Show>
      </button>
      <Show when={winInfo().private || profileName()}>
        <span class="window-badge" classList={{ private: winInfo().private }} title={winInfo().private ? 'Nothing you do in this window is kept' : `Profile: ${profileName()}`}>
          {winInfo().private ? 'Private' : profileName()}
        </span>
      </Show>

      <div class="words tabs" role="tablist" aria-label="Tabs">
        <For each={userTabs()}>{(t, i) => <TabWord tab={t} index={i()} />}</For>
        <For each={lentTabs()}>{(t, i) => <TabWord tab={t} index={userTabs().length + i()} />}</For>
      </div>
      <button class="text-btn word-new" aria-label="New tab" title="New tab (⌘T)" onClick={() => bridge.invoke('tabs:new')}>
        +
      </button>
      <Show when={browsing() && tab()?.zoom}>
        <button class="text-btn zoom-badge" title="Back to actual size (⌘0)" onClick={() => bridge.invoke('tabs:zoom', 0)}>
          {tab()!.zoom}%
        </button>
      </Show>
      {/* The empty stretch of the row is where the window is picked up and moved. A notice about the page sits in
          the middle of it, between two empty stretches, never inside one: a drag area takes every click. */}
      <div class="drag toolbar-gap" />
      <Notice />
      <div class="drag toolbar-gap" />
      <DownloadsButton />

      <Show when={!winInfo().private}>
        <div class="words tasks" aria-label="Tasks">
          <For each={shownTasks()}>{(s) => <TaskWord task={s} now={props.now} />}</For>
          <Show when={hidden() > 0}>
            <button class="text-btn" title="All tasks" onClick={() => bridge.invoke('app:tasks')}>
              +{hidden()}
            </button>
          </Show>
          <Show when={inTask() && currentSession()?.status === 'running'}>
            <button class="text-btn" onClick={() => stop(currentSession()!.id)}>
              Stop
            </button>
          </Show>
        </div>
      </Show>

      <nav class="toolbar-nav">
        <button class="text-btn" data-nav="tabs" classList={{ on: inOverview() }} onClick={() => bridge.invoke('app:overview')} title="Every tab at once (⇧⌘\)">
          Tabs
        </button>
        <Show when={!winInfo().private}>
          <button class="text-btn" data-nav="tasks" classList={{ on: inTasks() }} onClick={() => bridge.invoke('app:tasks')} title="Every task you have given Brewse (⇧⌘K)">
            Tasks
          </button>
          <button class="text-btn" data-nav="ask" onClick={() => bridge.invoke('dock:open')} title="Give Brewse a task (⌘K)">
            Ask
          </button>
        </Show>
      </nav>
    </div>
  )
}

/** Everything at once: each tab as a picture of its page. */
function Overview(): JSX.Element {
  const [thumbs] = createResource(() => bridge.invoke<Record<string, string>>('tabs:thumbs'))
  const pages = createMemo(() => tabs.tabs.filter((t) => t.owner === 'user' || !sessions.list.some((s) => s.id === t.session)))
  return (
    <div class="overview">
      <div class="over-col">
        <div class="over-label">Tabs</div>
        <div class="over-grid">
          <For each={pages()}>
            {(t, i) => (
              <div class="over-card" style={{ '--i': i() }} onClick={() => bridge.invoke('tabs:activate', t.id)}>
                <div class="over-thumb" classList={{ blank: !thumbs()?.[t.id] }} style={thumbs()?.[t.id] ? { 'background-image': `url("${thumbs()![t.id]}")` } : undefined}>
                  <Show when={!thumbs()?.[t.id]}>
                    <span>{host(t.url) || 'New tab'}</span>
                  </Show>
                </div>
                <div class="over-name">
                  <Favicon tab={t} />
                  <span class="word-text">{t.title || host(t.url) || 'New tab'}</span>
                  <button
                    class="word-x"
                    aria-label="Close tab"
                    onClick={(e) => {
                      e.stopPropagation()
                      void bridge.invoke('tabs:close', t.id)
                    }}
                  >
                    <Icon.close />
                  </button>
                </div>
              </div>
            )}
          </For>
          <button class="over-card new" style={{ '--i': pages().length }} onClick={() => bridge.invoke('tabs:new')}>
            <div class="over-thumb blank">
              <span>New tab</span>
            </div>
          </button>
        </div>
      </div>
    </div>
  )
}

/** A task that was put away has no live pages; what it had open is listed instead, to open again. */
function PastPages(props: { task: Session }): JSX.Element {
  return (
    <aside class="past-pages">
      <div class="log-head">Pages it used</div>
      <For each={props.task.pages ?? []}>
        {(p) => (
          <button class="past-page" title={p.url} onClick={() => bridge.invoke('tabs:create', { url: p.url })}>
            <span class="past-title">{p.title || host(p.url)}</span>
            <span class="past-host">{host(p.url)}</span>
          </button>
        )}
      </For>
    </aside>
  )
}

export function Window(): JSX.Element {
  const [width, setWidth] = createSignal(window.innerWidth)
  // Relative times ("2m") move on by themselves.
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(tick))

  onMount(() => {
    initShell()
    initAgent()
    void bridge.invoke<{ window: WindowInfo; profileName?: string }>('app:info').then((i) => {
      setWinInfo(i.window)
      setProfileName(i.profileName)
    })
    // Tasks from earlier are kept on disk; they are listed on the Tasks page and the new tab page.
    void loadTasks()
    window.addEventListener('resize', () => setWidth(window.innerWidth))
    // Escape steps back to the page: out of the overview, the lists, or a task whose field is empty.
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const mode = layout().mode
      if (mode === 'overview' || mode === 'tasks' || mode === 'library' || mode === 'settings') void bridge.invoke('layout:set', { mode: 'browse' })
      else if (inTask() && !(e.target as HTMLTextAreaElement | null)?.value) void bridge.invoke('layout:set', { mode: 'browse', peek: null })
    })
    bridge.on('app:edit-address', () => editAddress())
    // Development aid: open the most recent stored task and carry it on.
    bridge.on('app:dev-continue', async ({ prompt }: { prompt: string }) => {
      await loadTasks()
      const latest = sessions.list[0]
      if (!latest) return
      await openTask(latest.id)
      setSessions('current', latest.id)
      void ask(prompt, { scope: 'continue' })
    })
    bridge.on('app:focus-composer', () => setComposerFocus((n) => n + 1))
    bridge.on('app:ask', ({ prompt }: { prompt: string }) => void ask(prompt))
    bridge.on('app:toast', ({ text }: { text: string }) => showToast(text))
    // A task that starts working on the page you are looking at opens beside that page.
    bridge.on('core:agent', (e: { type: string; session: string; tab?: string }) => {
      if (e.type === 'attach' && layout().mode === 'browse' && e.tab === tabs.activeId && sessions.list.find((s) => s.id === e.session)?.status === 'running') {
        setSessions('current', e.session)
        void bridge.invoke('layout:set', { panel: PANEL })
      }
      // A task that ended on a page hands that page over. If you are watching the task, you are taken to the page.
      if (e.type === 'handoff' && e.tab) foldTask(e.session, e.tab, { activate: inTask() && sessions.current === e.session })
    })
    // What a site asks for, and passwords to save or fill.
    void bridge.invoke<PermissionPrompt[]>('perm:list').then((list) => setPrompts(list.filter((p) => tabs.tabs.some((t) => t.id === p.tab))))
    bridge.on('perm:prompt', (p: PermissionPrompt) => setPrompts([...prompts().filter((x) => x.id !== p.id), p]))
    bridge.on('perm:answered', ({ id }: { id: string }) => setPrompts(prompts().filter((x) => x.id !== id)))
    bridge.on('pw:offer', (o: PasswordOffer) => setOffers([...offers().filter((x) => x.tab !== o.tab || (x.kind === 'save' && o.kind === 'fill')), o]))
    bridge.on('find:open', () => {
      setFind({ ...find(), open: true })
      queueMicrotask(() => document.querySelector<HTMLInputElement>('.find-input')?.select())
    })
    bridge.on('find:result', (r: { matches: number; active: number }) => setFind({ ...find(), matches: r.matches, active: r.active }))
    bridge.on('find:step', ({ forward }: { forward: boolean }) => {
      if (!find().open || !find().text) return bridge.invoke('app:find')
      void bridge.invoke('find:query', { text: find().text, forward, findNext: true })
    })
    bridge.on('find:dev-type', ({ text }: { text: string }) => {
      setFind({ ...find(), text })
      void bridge.invoke('find:query', { text })
    })
  })

  createEffect(() => {
    const l = layout()
    const right = l.panel > 0 ? l.panel : 8
    const root = document.documentElement.style
    root.setProperty('--sidebar', '8px')
    root.setProperty('--panel', `${right}px`)
    // The floating window in a task view. The main process places the page with the same arithmetic (see shell.ts).
    const inset = Math.round(Math.min(420, Math.max(280, (width() - 8 - right) * 0.3)))
    root.setProperty('--inset-w', `${inset}px`)
    root.setProperty('--inset-h', `${Math.round(inset * 0.68)}px`)
  })

  // In a task view, keep every page the task is working in on screen, live.
  createEffect(() => {
    if (!inTask() || !sessions.current) return
    const peeks = taskPeeks(sessions.current)
    if (peeks.join() !== layout().peeks.join()) void bridge.invoke('layout:set', { peeks })
  })

  // ---- the conversation beside a page belongs to that tab ---------------------------
  // Each tab remembers whether its conversation was open beside it. Going to a tab
  // shows it as you left it; a conversation that needs your answer opens regardless.
  onMount(() =>
    bridge.on('app:open-thread', ({ id }: { id: string }) => {
      const tab = sessions.list.find((s) => s.id === id)?.attached
      if (tab && !panelOpenOn.has(tab)) wantPanel(tab)
    }),
  )
  let shownTab = tabs.activeId
  createEffect(
    on(
      () => [layout().panel > 0, layout().mode, tabs.activeId] as const,
      ([open, mode, active]) => {
        if (mode !== 'browse' || !active) return
        if (active === shownTab) {
          // The same tab: whatever the panel does now is what this tab remembers, unless it is about to give way.
          if (opening.tab && opening.tab !== active) return
          if (open) panelOpenOn.add(active)
          else panelOpenOn.delete(active)
          return
        }
        // Another tab: show its conversation as it was left there.
        shownTab = active
        if (opening.tab === active) opening.tab = null
        const thread = threadFor(active)
        const wants = !!thread && (panelOpenOn.has(active) || thread.status === 'waiting')
        if (wants) setSessions('current', thread!.id)
        if (wants !== open) void bridge.invoke('layout:set', { panel: wants ? PANEL : 0 })
      },
    ),
  )
  // Opening the panel on a page shows what has been asked on that page, or an empty field to ask in.
  createEffect(
    on(
      () => layout().panel > 0,
      (open) => {
        if (!open || layout().mode !== 'browse') return
        const thread = threadFor(tabs.activeId)
        if (thread) setSessions('current', thread.id)
        else if (!pendingThread()) setSessions('current', null)
      },
      { defer: true },
    ),
  )
  // A find bar belongs to the page it was opened on.
  createEffect(on(() => tabs.activeId, () => find().open && setFind({ open: false, text: '', matches: 0, active: 0 }), { defer: true }))
  // A permission question goes when its tab does.
  createEffect(() => {
    const ids = new Set(tabs.tabs.map((t) => t.id))
    if (prompts().some((p) => !ids.has(p.tab))) setPrompts(prompts().filter((p) => ids.has(p.tab)))
    if (offers().some((o) => !ids.has(o.tab))) setOffers(offers().filter((o) => ids.has(o.tab)))
  })

  // Looking at a conversation, in its own view or beside its page, counts as having read its outcome.
  createEffect(() => {
    const s = currentSession()
    if (s?.unread && (inTask() || (layout().panel > 0 && layout().mode === 'browse'))) markSeen(s.id)
  })

  // ---- how long a task stays in the row ---------------------------------------------------
  // A conversation whose page was closed has nowhere to live: it is put away, unless it is still working.
  createEffect(() => {
    const open = new Set(tabs.tabs.map((t) => t.id))
    for (const s of sessions.list) {
      if (!s.attached || open.has(s.attached) || s.retired || s.loaded === false) continue
      if (s.status === 'running' || s.status === 'waiting') continue
      withSession(s.id, (x) => (x.retired = true))
    }
  })
  // A finished task you have seen, and are not looking at, leaves the row after a while; so does the oldest
  // of those once the row is full. One you have not looked at yet stays until you do, and one you kept stays.
  createEffect(() => {
    const t = now()
    const lane = laneTasks()
    const viewing = (s: Session) => s.id === sessions.current && (inTask() || layout().panel > 0)
    const settled = lane.filter((s) => urgency(s) >= 3 && !s.unread && !s.pinned && !viewing(s))
    for (const s of settled) if (s.seenAt && t - s.seenAt > SETTLE_MS) retireTask(s.id)
    const extra = lane.filter((s) => urgency(s) >= 2).length - TASKS_SHOWN
    if (extra > 0)
      settled
        .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
        .slice(0, extra)
        .forEach((s) => retireTask(s.id))
  })
  // Once a task has finished, its pages go to sleep after a while, unless you are looking at them.
  const restTimers = new Map<string, ReturnType<typeof setTimeout>>()
  createEffect(() => {
    for (const s of sessions.list) {
      const idle = s.status === 'done' || s.status === 'error' || s.status === 'stopped'
      if (!idle) {
        clearTimeout(restTimers.get(s.id))
        restTimers.delete(s.id)
        continue
      }
      if (restTimers.has(s.id) || !pagesOf(s.id).some((t) => !t.asleep)) continue
      restTimers.set(
        s.id,
        setTimeout(() => {
          restTimers.delete(s.id)
          const live = sessions.list.find((x) => x.id === s.id)
          if (live && live.status !== 'running' && live.status !== 'waiting' && !(inTask() && sessions.current === s.id)) restPages(s.id)
        }, REST_MS),
      )
    }
  })
  // When it is your turn on a task's page and you are on that page, answering takes you back to the task.
  let turnTab: string | null = null
  createEffect(() => {
    const active = activeTab()
    const task = active?.owner === 'agent' ? sessions.list.find((s) => s.id === active.session) : undefined
    const turn = turnOf(task)
    if (turn && active && turn.tab === active.id) turnTab = active.id
    else if (turnTab && active && turnTab === active.id && task && !turn) {
      turnTab = null
      void openTask(task.id)
    }
  })

  /** A request just made on this page, whose conversation has not been tied to the tab yet. */
  const pendingThread = () => {
    const s = currentSession()
    return !!s && s.status === 'running' && !s.attached && !tabs.tabs.some((t) => t.session === s.id)
  }

  // A page that is being worked on has a border around it for as long as the work goes on.
  const workState = createMemo<'working' | 'waiting' | null>(() => {
    const tab = activeTab()
    if (layout().mode !== 'browse' || !tab || isBlank(tab.url)) return null
    const thread = threadFor(tab.id)
    return thread?.status === 'running' ? 'working' : thread?.status === 'waiting' ? 'waiting' : null
  })
  createEffect(() => {
    if (!!workState() !== layout().frame) void bridge.invoke('layout:set', { frame: !!workState() })
  })

  const tileIds = createMemo(() => layout().tiles.map((t) => t.id), undefined, {
    equals: (a, b) => a.join() === b.join(),
  })
  const tile = (id: string) => layout().tiles.find((t) => t.id === id)
  const moreTiles = () => (sessions.current && inTask() ? Math.max(0, taskPeeks(sessions.current).length - layout().tiles.length) : 0)
  // The log runs under the live pages, in the same column.
  const logStyle = (): JSX.CSSProperties => {
    const tiles = layout().tiles
    const past = !tiles.length && (currentSession()?.pages?.length ?? 0) > 0
    if (!tiles.length)
      return {
        right: '22px',
        top: past ? `calc(var(--toolbar) + ${28 + Math.min(6, currentSession()!.pages!.length) * 44}px)` : 'calc(var(--toolbar) + 14px)',
        width: 'var(--inset-w)',
      }
    const bottom = Math.max(...tiles.map((t) => t.y + t.height))
    return {
      left: `${tiles[0].x}px`,
      top: `${bottom + (moreTiles() ? 34 : 12)}px`,
      width: `${tiles[0].width}px`,
    }
  }

  return (
    <div class="chrome">
      <div class="drag frame-drag" />
      <div
        class="card"
        classList={{
          working: !!workState(),
          waiting: workState() === 'waiting',
          task: inTask(),
          'with-inset': inTask() && layout().tiles.length > 0,
        }}
      >
        <Toolbar now={now()} />
        <Show when={inTask()}>
          <Conversation variant="center" />
          <Show when={currentSession()}>
            {(s) => (
              <div class="task-actions">
                <Show when={homeOf(s()) === 'lane' && s().status !== 'running' && s().status !== 'waiting'}>
                  <button class="text-btn" classList={{ on: !!s().pinned }} title="Keep this task in the row after you have seen it" onClick={() => pinTask(s().id, !s().pinned)}>
                    {s().pinned ? 'Kept in row' : 'Keep in row'}
                  </button>
                </Show>
                <button
                  class="text-btn"
                  onClick={() => {
                    void bridge.invoke('layout:set', { mode: 'browse', peek: null })
                    closeTask(s().id)
                  }}
                >
                  {s().status === 'running' ? 'Stop and close' : 'Close task'}
                </button>
              </div>
            )}
          </Show>
          {/* Every page the task is working in, live: one large, the rest small. Each is the real page, scaled. */}
          <For each={tileIds()}>
            {(id) => {
              // A tile's frame is read once more as it leaves; it keeps the last place it had.
              let last = tile(id)!
              const t = () => (last = tile(id) ?? last)
              const tab = () => tabs.tabs.find((x) => x.id === id)
              const worker = () => workerOfTab(currentSession(), id)
              const active = () => {
                const s = currentSession()
                if (!s || s.status !== 'running') return false
                const w = worker()
                return w ? w.status === 'running' : !!tab()?.busy || (!!t()?.primary && !s.workers?.length)
              }
              const mine = () => tab()?.owner === 'user'
              const working = () => currentSession()?.status === 'running' || currentSession()?.status === 'waiting'
              return (
                <div
                  class="tile"
                  classList={{ primary: t().primary, working: active() }}
                  style={{
                    left: `${t().x}px`,
                    top: `${t().y}px`,
                    width: `${t().width}px`,
                    height: `${t().height}px`,
                    '--header': `${t().header}px`,
                  }}
                >
                  <div class="tile-head" title={t().primary ? undefined : 'Show this page large'} onClick={() => !t().primary && sessions.current && pinTile(sessions.current, id)}>
                    <span class="tile-name">{worker()?.label || host(tab()?.url ?? '') || tab()?.title || 'New page'}</span>
                    <Show when={t().primary && worker()?.label}>
                      <span class="tile-host">{host(tab()?.url ?? '')}</span>
                    </Show>
                    <Show when={t().primary}>
                      <Show
                        when={!mine()}
                        fallback={
                          <button
                            class="text-btn"
                            title="Go to this page, with the conversation beside it"
                            onClick={(e) => {
                              e.stopPropagation()
                              void bridge.invoke('app:open-thread', { id: sessions.current, tab: id })
                            }}
                          >
                            Open
                          </button>
                        }
                      >
                        <button
                          class="text-btn"
                          title={working() ? 'Stop the task and take this page as one of your tabs. Reply beside it to carry on.' : 'Keep this page as one of your tabs, with the conversation beside it'}
                          onClick={(e) => {
                            e.stopPropagation()
                            if (sessions.current) foldTask(sessions.current, id, { activate: true })
                          }}
                        >
                          {working() ? 'Take over' : 'Keep page'}
                        </button>
                      </Show>
                    </Show>
                  </div>
                </div>
              )
            }}
          </For>
          <Show when={moreTiles() > 0}>
            <div
              class="tile-more"
              style={{
                left: `${layout().tiles[0]?.x ?? 0}px`,
                top: `${Math.max(0, ...layout().tiles.map((x) => x.y + x.height)) + 8}px`,
              }}
            >
              and {moreTiles()} more {moreTiles() === 1 ? 'page' : 'pages'}
            </div>
          </Show>
          <Show when={!layout().tiles.length && (currentSession()?.pages?.length ?? 0) > 0}>
            <PastPages task={currentSession()!} />
          </Show>
          <TaskLog style={logStyle()} />
        </Show>
        <Show when={inTasks()}>
          <TasksPage now={now()} />
        </Show>
        <Show when={layout().mode === 'library'}>
          <Library now={now()} />
        </Show>
        <Show when={layout().mode === 'settings'}>
          <Settings />
        </Show>
        <Show when={inOverview()}>
          <Overview />
        </Show>
        {/* A tab that has not been taken anywhere yet shows the start page. */}
        <Show when={layout().mode === 'browse' && activeTab() && isBlank(activeTab()!.url)}>
          <StartPage now={now()} private={winInfo().private} />
        </Show>
        <Show when={layout().mode === 'browse' && !tabs.activeId}>
          <div class="empty-state">
            <p>⌘T opens a tab. ⌘K gives Brewse a task.</p>
          </div>
        </Show>
      </div>
      <Show when={layout().panel > 0 && layout().mode === 'browse' && !winInfo().private}>
        <Conversation />
      </Show>
    </div>
  )
}

export { isPageThread }
