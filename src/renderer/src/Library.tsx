import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onMount, type JSX } from 'solid-js'
import type { Bookmark, DownloadInfo, HistoryEntry } from '../../shared/protocol'
import { bridge, core } from './bridge'
import { Icon } from './icons'

// The library: what the browser keeps for you. History, bookmarks and
// downloads, each searchable, each with a way to remove what you no longer
// want kept. It shares its look with the Tasks page: a column to choose from,
// and the list itself.

type Section = 'history' | 'bookmarks' | 'downloads'
const SECTIONS: { id: Section; label: string }[] = [
  { id: 'history', label: 'History' },
  { id: 'bookmarks', label: 'Bookmarks' },
  { id: 'downloads', label: 'Downloads' },
]

const DAY = 86_400_000

function host(url: string | undefined): string {
  try {
    return url ? new URL(url).host.replace(/^www\./, '') : ''
  } catch {
    return ''
  }
}

function dayLabel(at: number, now: number): string {
  const start = new Date(now).setHours(0, 0, 0, 0)
  if (at >= start) return 'Today'
  if (at >= start - DAY) return 'Yesterday'
  return new Date(at).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Open a page from the library: in the tab in view if it is empty, otherwise in a new one. */
const openUrl = (url: string) => void bridge.invoke('tabs:create', { url })

function Fav(props: { url: string; favicon?: string }): JSX.Element {
  const [failed, setFailed] = createSignal(false)
  return (
    <span class="lib-fav">
      <Show when={props.favicon && !failed()} fallback={<span>{(host(props.url)[0] ?? '').toUpperCase()}</span>}>
        <img src={props.favicon} alt="" draggable={false} onError={() => setFailed(true)} />
      </Show>
    </span>
  )
}

function History(props: { now: number }): JSX.Element {
  const [query, setQuery] = createSignal('')
  const [rows, setRows] = createSignal<(HistoryEntry & { favicon?: string })[]>([])
  const [more, setMore] = createSignal(true)
  const load = async (reset: boolean) => {
    const before = reset ? undefined : rows()[rows().length - 1]?.last
    const page = await core<(HistoryEntry & { favicon?: string })[]>('history.list', { q: query(), before, limit: 150 }).catch(() => [])
    setRows(reset ? page : [...rows(), ...page])
    setMore(page.length === 150)
  }
  createEffect(on(query, () => void load(true)))
  onMount(() => bridge.on('data:cleared', () => void load(true)))
  const groups = createMemo(() => {
    const out: { label: string; rows: (HistoryEntry & { favicon?: string })[] }[] = []
    for (const r of rows()) {
      const label = dayLabel(r.last, props.now)
      if (out[out.length - 1]?.label !== label) out.push({ label, rows: [] })
      out[out.length - 1].rows.push(r)
    }
    return out
  })
  return (
    <>
      <header class="lib-head">
        <h1>History</h1>
        <label class="tl-search wide">
          <Icon.search />
          <input spellcheck={false} placeholder="Search history" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} autofocus />
        </label>
        <button class="text-btn" onClick={() => bridge.invoke('app:settings', 'privacy')}>
          Clear history…
        </button>
      </header>
      <div class="lib-scroll" onScroll={(e) => more() && e.currentTarget.scrollTop + e.currentTarget.clientHeight > e.currentTarget.scrollHeight - 400 && void load(false)}>
        <Show when={rows().length} fallback={<p class="lib-empty">{query() ? 'Nothing matches.' : 'Pages you visit are listed here.'}</p>}>
          <For each={groups()}>
            {(g) => (
              <section class="lib-group">
                <div class="tl-label">{g.label}</div>
                <For each={g.rows}>
                  {(r) => (
                    <div class="lib-row" onClick={() => openUrl(r.url)} title={r.url}>
                      <span class="lib-time">{new Date(r.last).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                      <Fav url={r.url} favicon={r.favicon} />
                      <span class="lib-title">{r.title || r.url}</span>
                      <span class="lib-host">{host(r.url)}</span>
                      <button
                        class="text-btn lib-act"
                        onClick={(e) => {
                          e.stopPropagation()
                          void core('history.forget', { url: r.url }).then(() => setRows(rows().filter((x) => x.url !== r.url)))
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </For>
              </section>
            )}
          </For>
        </Show>
      </div>
    </>
  )
}

function Bookmarks(): JSX.Element {
  const [query, setQuery] = createSignal('')
  const [list, { refetch }] = createResource(() => core<Bookmark[]>('bookmarks.list').catch(() => [] as Bookmark[]))
  const [editing, setEditing] = createSignal<number | null>(null)
  onMount(() => bridge.on('bookmarks:changed', () => void refetch()))
  const folders = createMemo(() => {
    const q = query().trim().toLowerCase()
    const map = new Map<string, Bookmark[]>()
    for (const b of list() ?? []) {
      if (q && !`${b.title} ${b.url}`.toLowerCase().includes(q)) continue
      const f = b.folder || 'Bookmarks'
      map.set(f, [...(map.get(f) ?? []), b])
    }
    return [...map.entries()]
  })
  return (
    <>
      <header class="lib-head">
        <h1>Bookmarks</h1>
        <label class="tl-search wide">
          <Icon.search />
          <input spellcheck={false} placeholder="Search bookmarks" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        </label>
        <button class="text-btn" onClick={() => bridge.invoke('app:settings', 'import')}>
          Import…
        </button>
      </header>
      <div class="lib-scroll">
        <Show when={folders().length} fallback={<p class="lib-empty">{query() ? 'Nothing matches.' : 'Press ⌘D on a page to bookmark it, or import bookmarks from another browser.'}</p>}>
          <For each={folders()}>
            {([folder, items]) => (
              <section class="lib-group">
                <div class="tl-label">{folder}</div>
                <For each={items}>
                  {(b) => (
                    <div class="lib-row" onClick={() => editing() !== b.id && openUrl(b.url)} title={b.url}>
                      <Icon.star />
                      <Show when={editing() === b.id} fallback={<span class="lib-title">{b.title || b.url}</span>}>
                        <input
                          class="lib-edit"
                          value={b.title}
                          ref={(el) => queueMicrotask(() => el.select())}
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditing(null)
                            if (e.key === 'Enter') {
                              void core('bookmarks.update', { id: b.id, title: e.currentTarget.value }).then(() => refetch())
                              setEditing(null)
                            }
                          }}
                          onBlur={() => setEditing(null)}
                        />
                      </Show>
                      <span class="lib-host">{host(b.url)}</span>
                      <button
                        class="text-btn lib-act"
                        onClick={(e) => {
                          e.stopPropagation()
                          setEditing(b.id)
                        }}
                      >
                        Rename
                      </button>
                      <button
                        class="text-btn lib-act"
                        onClick={(e) => {
                          e.stopPropagation()
                          void core('bookmarks.remove', { id: b.id }).then(() => refetch())
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </For>
              </section>
            )}
          </For>
        </Show>
      </div>
    </>
  )
}

function Downloads(): JSX.Element {
  const [list, setList] = createSignal<DownloadInfo[]>([])
  onMount(() => {
    void bridge.invoke<DownloadInfo[]>('downloads:list').then(setList)
    bridge.on('downloads:state', setList)
  })
  const act = (id: string, action: string) => void bridge.invoke('downloads:act', { id, action })
  return (
    <>
      <header class="lib-head">
        <h1>Downloads</h1>
        <span class="lib-head-gap" />
        <Show when={list().some((d) => d.state !== 'progressing' && d.state !== 'paused' && d.state !== 'dangerous')}>
          <button class="text-btn" onClick={() => bridge.invoke('downloads:clear')}>
            Clear list
          </button>
        </Show>
      </header>
      <div class="lib-scroll">
        <Show when={list().length} fallback={<p class="lib-empty">Files you download go to your Downloads folder and are listed here.</p>}>
          <For each={list()}>
            {(d) => (
              <div class="dl-row" classList={{ done: d.state === 'completed', bad: d.state === 'cancelled' || d.state === 'interrupted', warn: d.state === 'dangerous' }} onDblClick={() => act(d.id, 'open')}>
                <span class="dl-icon">
                  <Icon.down />
                </span>
                <div class="dl-main">
                  <div class="dl-name">{d.filename}</div>
                  <Switch>
                    <Match when={d.state === 'dangerous'}>
                      <div class="dl-line warn">This kind of file can run code on your Mac. Keep it only if you trust {host(d.url) || 'where it came from'}.</div>
                    </Match>
                    <Match when={d.state === 'progressing' || d.state === 'paused'}>
                      <div class="dl-bar">
                        <div class="dl-fill" style={{ width: d.total ? `${Math.round((d.received / d.total) * 100)}%` : '30%' }} classList={{ indeterminate: !d.total }} />
                      </div>
                      <div class="dl-line">
                        {size(d.received)}
                        {d.total ? ` of ${size(d.total)}` : ''}
                        {d.state === 'paused' ? ' · paused' : ''}
                      </div>
                    </Match>
                    <Match when={d.state === 'completed'}>
                      <div class="dl-line">
                        {size(d.total || d.received)} · {host(d.url)}
                      </div>
                    </Match>
                    <Match when={true}>
                      <div class="dl-line">{d.state === 'cancelled' ? 'Cancelled' : 'Failed'}</div>
                    </Match>
                  </Switch>
                </div>
                <div class="dl-acts">
                  <Switch>
                    <Match when={d.state === 'dangerous'}>
                      <button class="text-btn" onClick={() => act(d.id, 'cancel')}>
                        Discard
                      </button>
                      <button class="pill quiet" onClick={() => act(d.id, 'keep')}>
                        Keep
                      </button>
                    </Match>
                    <Match when={d.state === 'progressing' || d.state === 'paused'}>
                      <button class="text-btn" onClick={() => act(d.id, d.state === 'paused' ? 'resume' : 'pause')}>
                        {d.state === 'paused' ? 'Resume' : 'Pause'}
                      </button>
                      <button class="text-btn" onClick={() => act(d.id, 'cancel')}>
                        Cancel
                      </button>
                    </Match>
                    <Match when={d.state === 'completed'}>
                      <button class="text-btn" onClick={() => act(d.id, 'open')}>
                        Open
                      </button>
                      <button class="text-btn" onClick={() => act(d.id, 'reveal')}>
                        Show in Finder
                      </button>
                      <button class="text-btn" onClick={() => act(d.id, 'forget')}>
                        Remove
                      </button>
                    </Match>
                    <Match when={true}>
                      <button class="text-btn" onClick={() => openUrl(d.url)}>
                        Try again
                      </button>
                      <button class="text-btn" onClick={() => act(d.id, 'forget')}>
                        Remove
                      </button>
                    </Match>
                  </Switch>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>
    </>
  )
}

// The section asked for can arrive just before the library is drawn, so it is kept outside it.
const [section, setSection] = createSignal<Section>('history')
if (document.documentElement.dataset.route !== 'overlay') bridge.on('app:library', (p: { section?: Section }) => p.section && setSection(p.section))

export function Library(props: { now: number }): JSX.Element {
  return (
    <div class="library">
      <nav class="lib-nav" aria-label="Library">
        <For each={SECTIONS}>
          {(s) => (
            <button classList={{ on: section() === s.id }} aria-current={section() === s.id} onClick={() => setSection(s.id)}>
              {s.label}
            </button>
          )}
        </For>
      </nav>
      <section class="lib-main">
        <Switch>
          <Match when={section() === 'history'}>
            <History now={props.now} />
          </Match>
          <Match when={section() === 'bookmarks'}>
            <Bookmarks />
          </Match>
          <Match when={section() === 'downloads'}>
            <Downloads />
          </Match>
        </Switch>
      </section>
    </div>
  )
}
