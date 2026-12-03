import { For, Show, createEffect, createMemo, createSignal, on, onMount, type JSX } from 'solid-js'
import { bridge, core } from './bridge'
import { Icon } from './icons'
import { Markdown } from './markdown'
import { clearTasks, deleteTask, headlineOf, homeOf, lastTurn, openTask, sessions, turnOf, withSession, type Session } from './store'

// The Tasks page: everything you have asked Brewse to do, kept. A list on the
// left, newest first and what is going on now at the top; the one chosen is
// shown on the right, with what came of it, so you can see an answer again
// without opening the task. Opening it carries it on.

const DAY = 86_400_000

type Filter = 'all' | 'active' | 'done' | 'failed'
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'done', label: 'Done' },
  { id: 'failed', label: 'Failed' },
]

function host(url: string | undefined): string {
  try {
    return url ? new URL(url).host.replace(/^www\./, '') : ''
  } catch {
    return ''
  }
}

/** Which day a task belongs under. */
function dayOf(at: number, now: number): string {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  if (at >= start.getTime()) return 'Today'
  if (at >= start.getTime() - DAY) return 'Yesterday'
  if (at >= start.getTime() - 6 * DAY) return 'This week'
  return 'Earlier'
}

/** When a task last finished: the time for today, the date otherwise. */
function when(at: number | undefined, now: number): string {
  if (!at) return ''
  const d = new Date(at)
  if (dayOf(at, now) === 'Today') return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

/** The word for where a task stands. */
export function standing(s: Session): { word: string; tone: 'live' | 'needs' | 'ready' | 'bad' | 'quiet' } {
  if (s.status === 'running') return { word: 'Working', tone: 'live' }
  if (s.status === 'waiting') return { word: turnOf(s) ? 'Your turn' : 'Needs you', tone: 'needs' }
  if (s.unread) return { word: 'Ready', tone: 'ready' }
  if (s.status === 'error') return { word: 'Failed', tone: 'bad' }
  if (s.status === 'stopped') return { word: 'Stopped', tone: 'quiet' }
  return { word: 'Done', tone: 'quiet' }
}

const matchesFilter = (s: Session, f: Filter) =>
  f === 'all' ? true : f === 'active' ? s.status === 'running' || s.status === 'waiting' || homeOf(s) !== 'away' : f === 'done' ? s.status === 'done' : s.status === 'error' || s.status === 'stopped'

function Row(props: { task: Session; now: number; selected: boolean; onSelect: () => void }): JSX.Element {
  const s = () => props.task
  const state = () => standing(s())
  let el!: HTMLDivElement
  createEffect(() => props.selected && el.scrollIntoView({ block: 'nearest' }))
  return (
    <div ref={el} class="tl-row" role="option" aria-selected={props.selected} classList={{ selected: props.selected, unread: !!s().unread, [`tone-${state().tone}`]: true }} onClick={props.onSelect} onDblClick={() => void openTask(s().id)}>
      <span class="dot" title={state().word} />
      <div class="tl-main">
        <div class="tl-title">{s().title}</div>
        <div class="tl-line">
          <Show when={s().pageUrl}>
            <span class="tl-page">On {host(s().pageUrl)} · </span>
          </Show>
          {headlineOf(s()) || (s().status === 'running' ? 'Working on it…' : s().status === 'stopped' ? 'Stopped before it finished' : '')}
        </div>
      </div>
      <span class="tl-when">{state().tone === 'quiet' ? when(s().at, props.now) : state().word}</span>
    </div>
  )
}

/** The task chosen in the list: what was asked, what came of it, and what it used. */
function Detail(props: { task: Session; now: number; onRemove: () => void }): JSX.Element {
  const s = () => props.task
  const state = () => standing(s())
  const turn = createMemo(() => lastTurn(s()))
  const files = () => s().items.flatMap((i) => (i.kind === 'files' ? i.files : []))
  const asks = () => s().items.filter((i) => i.kind === 'user').length
  const [confirm, setConfirm] = createSignal(false)
  createEffect(on(() => s().id, () => setConfirm(false)))
  return (
    <article class="td">
      <div class="td-top">
        <span class="td-state" classList={{ [`tone-${state().tone}`]: true }}>
          <span class="dot" />
          {state().word}
        </span>
        <span class="td-meta">
          {new Date(s().created ?? s().at ?? 0).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
          <Show when={turn().steps.length}> · {turn().steps.length} steps</Show>
          <Show when={turn().outcome}> · {(turn().outcome!.ms / 1000).toFixed(0)}s</Show>
          <Show when={s().pageUrl}> · on {host(s().pageUrl)}</Show>
        </span>
      </div>
      <h2 class="td-title">{s().title}</h2>
      <Show when={asks() > 1}>
        <p class="td-sub">Latest of {asks()} requests: “{turn().request}”</p>
      </Show>

      <div class="td-body">
        <Show when={s().loaded !== false} fallback={<p class="td-empty">Loading…</p>}>
          <Show when={turn().answer.trim()} fallback={<p class="td-empty">{turn().failure ?? (s().status === 'running' ? 'Working on it. Open the task to watch.' : 'Nothing was said.')}</p>}>
            <Markdown text={turn().answer} onLink={(url) => void bridge.invoke('tabs:create', { url })} />
          </Show>
        </Show>
      </div>

      <Show when={files().length > 0}>
        <div class="td-section">
          <div class="td-label">Files it made</div>
          <For each={files()}>
            {(f) => (
              <button class="td-item" title={f.path} onClick={() => bridge.invoke('app:open-file', f.path)}>
                <Icon.folder />
                <span>{f.name}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={(s().pages?.length ?? 0) > 0}>
        <div class="td-section">
          <div class="td-label">Pages it used</div>
          <For each={s().pages}>
            {(p) => (
              <button class="td-item" title={p.url} onClick={() => bridge.invoke('tabs:create', { url: p.url })}>
                <Icon.globe />
                <span>{p.title || host(p.url)}</span>
                <span class="td-item-host">{host(p.url)}</span>
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="td-actions">
        <button class="pill" onClick={() => void openTask(s().id)}>
          {s().status === 'running' || s().status === 'waiting' ? 'Go to task' : 'Open and carry on'}
        </button>
        <span class="td-gap" />
        <button
          class="text-btn"
          classList={{ on: confirm() }}
          onMouseLeave={() => setConfirm(false)}
          onClick={() => {
            if (!confirm()) return setConfirm(true)
            props.onRemove()
          }}
        >
          {confirm() ? 'Remove for good?' : 'Remove'}
        </button>
      </div>
    </article>
  )
}

export function TasksPage(props: { now: number }): JSX.Element {
  const [query, setQuery] = createSignal('')
  const [filter, setFilter] = createSignal<Filter>('all')
  const [chosen, setChosen] = createSignal<string | null>(null)
  const [confirming, setConfirming] = createSignal(false)
  let input!: HTMLInputElement
  onMount(() => input.focus())

  const matching = createMemo(() => {
    const q = query().trim().toLowerCase()
    return sessions.list.filter((s) => matchesFilter(s, filter()) && (!q || `${s.title} ${headlineOf(s)} ${s.pageUrl ?? ''}`.toLowerCase().includes(q)))
  })
  const groups = createMemo(() => {
    const now: Session[] = []
    const byDay = new Map<string, Session[]>()
    for (const s of matching()) {
      if (s.status === 'running' || s.status === 'waiting') now.push(s)
      else {
        const day = dayOf(s.at ?? s.created ?? 0, props.now)
        byDay.set(day, [...(byDay.get(day) ?? []), s])
      }
    }
    const out: { label: string; tasks: Session[] }[] = []
    if (now.length) out.push({ label: 'Now', tasks: now })
    for (const label of ['Today', 'Yesterday', 'This week', 'Earlier']) {
      const tasks = byDay.get(label)
      if (tasks?.length) out.push({ label, tasks: tasks.sort((a, b) => (b.at ?? 0) - (a.at ?? 0)) })
    }
    return out
  })
  const ordered = createMemo(() => groups().flatMap((g) => g.tasks))
  const selected = createMemo(() => ordered().find((s) => s.id === chosen()) ?? ordered()[0])
  // The one shown on the right is read from disk the first time it is chosen.
  createEffect(
    on(
      () => selected()?.id,
      async (id) => {
        const s = sessions.list.find((x) => x.id === id)
        if (!s || s.loaded !== false) return
        const record = await core<{ items: Session['items']; workers: Session['workers']; pages?: Session['pages'] } | null>('tasks.get', { id }).catch(() => null)
        withSession(s.id, (x) => {
          x.loaded = true
          if (!record) return
          x.items = record.items
          x.workers = record.workers
          x.pages = record.pages
        })
      },
    ),
  )
  const finished = () => sessions.list.filter((s) => s.status !== 'running' && s.status !== 'waiting').length
  const count = (f: Filter) => sessions.list.filter((s) => matchesFilter(s, f)).length

  const move = (by: number) => {
    const list = ordered()
    const i = Math.max(0, list.findIndex((s) => s.id === selected()?.id))
    const next = list[Math.max(0, Math.min(list.length - 1, i + by))]
    if (next) setChosen(next.id)
  }
  const remove = (s: Session) => {
    const list = ordered()
    const i = list.indexOf(s)
    setChosen(list[i + 1]?.id ?? list[i - 1]?.id ?? null)
    deleteTask(s.id)
  }

  return (
    <div
      class="tasks-page"
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') (e.preventDefault(), move(1))
        else if (e.key === 'ArrowUp') (e.preventDefault(), move(-1))
        else if (e.key === 'Enter' && selected()) void openTask(selected()!.id)
      }}
    >
      <aside class="tl">
        <header class="tl-head">
          <h1>Tasks</h1>
          <span class="tl-count">{sessions.list.length}</span>
        </header>
        <label class="tl-search">
          <Icon.search />
          <input ref={input} spellcheck={false} placeholder="Search tasks" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Escape' && query() && (e.preventDefault(), setQuery(''))} />
        </label>
        <div class="segmented" role="tablist" aria-label="Show">
          <For each={FILTERS}>
            {(f) => (
              <button role="tab" aria-selected={filter() === f.id} classList={{ on: filter() === f.id }} onClick={() => setFilter(f.id)}>
                {f.label}
                <Show when={f.id !== 'all' && count(f.id) > 0}>
                  <span class="seg-n">{count(f.id)}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="tl-scroll" role="listbox" aria-label="Tasks">
          <Show
            when={groups().length > 0}
            fallback={<p class="tl-empty">{sessions.list.length ? 'Nothing matches.' : 'Nothing yet. Ask from a new tab, or press ⌘K on a page, and it is kept here.'}</p>}
          >
            <For each={groups()}>
              {(group) => (
                <section class="tl-group">
                  <div class="tl-label">{group.label}</div>
                  <For each={group.tasks}>{(task) => <Row task={task} now={props.now} selected={selected()?.id === task.id} onSelect={() => setChosen(task.id)} />}</For>
                </section>
              )}
            </For>
          </Show>
        </div>
        <Show when={finished() > 0}>
          <footer class="tl-foot">
            <button
              class="text-btn"
              classList={{ on: confirming() }}
              onClick={() => {
                if (!confirming()) return setConfirming(true)
                clearTasks()
                setConfirming(false)
              }}
              onMouseLeave={() => setConfirming(false)}
            >
              {confirming() ? `Remove all ${finished()} finished tasks?` : 'Clear finished'}
            </button>
          </footer>
        </Show>
      </aside>
      <section class="tasks-detail">
        <Show when={selected()} fallback={<p class="td-none">Choose a task to see what came of it.</p>}>
          {(s) => <Detail task={s()} now={props.now} onRemove={() => remove(s())} />}
        </Show>
      </section>
    </div>
  )
}
