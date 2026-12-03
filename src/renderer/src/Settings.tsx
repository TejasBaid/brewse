import { For, Match, Show, Switch, createResource, createSignal, onMount, type JSX } from 'solid-js'
import { bridge, core } from './bridge'

// Settings, as a page of its own: the browser's settings first, then the
// agent's. Each section is short, and says plainly what a setting does.

type Section = 'general' | 'privacy' | 'passwords' | 'sites' | 'extensions' | 'import' | 'agent' | 'about'
const SECTIONS: { id: Section; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'privacy', label: 'Privacy & security' },
  { id: 'passwords', label: 'Passwords' },
  { id: 'sites', label: 'Site permissions' },
  { id: 'extensions', label: 'Extensions' },
  { id: 'import', label: 'Import' },
  { id: 'agent', label: 'Agent' },
  { id: 'about', label: 'About' },
]

interface Prefs {
  theme: 'system' | 'light' | 'dark'
  sendCrashes: boolean
  updateChannel: 'latest' | 'beta'
  profiles: { id: string; name: string }[]
  keepTasksDays: number
  keepHistoryDays: number
  safeBrowsing: boolean
}

const [section, setSection] = createSignal<Section>('general')
if (document.documentElement.dataset.route !== 'overlay') bridge.on('app:settings-section', (p: { section?: Section }) => p.section && setSection(p.section))

const [prefs, { mutate: setPrefsLocal }] = createResource(() => bridge.invoke<Prefs>('prefs:get'))
const setPref = (patch: Partial<Prefs>) => {
  setPrefsLocal((p) => (p ? { ...p, ...patch } : p))
  void bridge.invoke<Prefs>('prefs:set', patch).then((p) => setPrefsLocal(p))
}

function host(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '')
  } catch {
    return url
  }
}

function Group(props: { title: string; note?: string; children: JSX.Element }): JSX.Element {
  return (
    <section class="st-group">
      <h3>{props.title}</h3>
      <Show when={props.note}>
        <p class="st-note">{props.note}</p>
      </Show>
      <div class="st-rows">{props.children}</div>
    </section>
  )
}

function Row(props: { label: string; note?: string; children?: JSX.Element }): JSX.Element {
  return (
    <div class="st-row">
      <div class="st-row-text">
        <span>{props.label}</span>
        <Show when={props.note}>
          <span class="st-row-note">{props.note}</span>
        </Show>
      </div>
      <div class="st-row-control">{props.children}</div>
    </div>
  )
}

function Toggle(props: { on: boolean; onChange: (on: boolean) => void; label: string }): JSX.Element {
  return <button class="switch" role="switch" aria-checked={props.on} aria-label={props.label} classList={{ on: props.on }} onClick={() => props.onChange(!props.on)} />
}

function Choice<T extends string | number>(props: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; label: string }): JSX.Element {
  return (
    <div class="segmented small" role="radiogroup" aria-label={props.label}>
      <For each={props.options}>
        {(o) => (
          <button role="radio" aria-checked={props.value === o.id} classList={{ on: props.value === o.id }} onClick={() => props.onChange(o.id)}>
            {o.label}
          </button>
        )}
      </For>
    </div>
  )
}

// ---- General -------------------------------------------------------------------------

function General(): JSX.Element {
  const [def, { refetch }] = createResource(() => bridge.invoke<{ http: boolean; https: boolean; packaged: boolean }>('browser:default'))
  const [name, setName] = createSignal('')
  const isDefault = () => !!def()?.http && !!def()?.https
  return (
    <>
      <Group title="Default browser">
        <Row label={isDefault() ? 'Brewse is your default browser' : 'Brewse is not your default browser'} note={def() && !def()!.packaged ? 'Only an installed copy of Brewse can be the default.' : 'Links you open in other apps open here.'}>
          <Show when={!isDefault()}>
            <button class="pill quiet" disabled={def() && !def()!.packaged} onClick={() => void bridge.invoke('browser:make-default').then(() => setTimeout(refetch, 1500))}>
              Make default
            </button>
          </Show>
        </Row>
      </Group>
      <Group title="Appearance">
        <Row label="Theme">
          <Choice
            label="Theme"
            value={prefs()?.theme ?? 'system'}
            options={[
              { id: 'system', label: 'System' },
              { id: 'light', label: 'Light' },
              { id: 'dark', label: 'Dark' },
            ]}
            onChange={(theme) => setPref({ theme })}
          />
        </Row>
      </Group>
      <Group title="Profiles" note="Each profile has its own sign-ins, cookies and site data, in windows of its own. History and bookmarks are shared.">
        <Row label="Personal" note="The profile Brewse started with">
          <button class="text-btn" onClick={() => bridge.invoke('app:new-window', {})}>
            New window
          </button>
        </Row>
        <For each={prefs()?.profiles ?? []}>
          {(p) => (
            <Row label={p.name}>
              <button class="text-btn" onClick={() => bridge.invoke('app:new-window', { profile: p.id })}>
                New window
              </button>
              <button
                class="text-btn"
                onClick={() => {
                  if (confirm(`Remove the profile "${p.name}"? Its sign-ins and site data are deleted.`)) void bridge.invoke<Prefs['profiles']>('profiles:remove', p.id).then((profiles) => setPrefsLocal((x) => (x ? { ...x, profiles } : x)))
                }}
              >
                Remove
              </button>
            </Row>
          )}
        </For>
        <div class="st-add">
          <input placeholder="Work" value={name()} onInput={(e) => setName(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button class="text-btn on" disabled={!name().trim()} onClick={add}>
            Add profile
          </button>
        </div>
      </Group>
    </>
  )
  function add() {
    if (!name().trim()) return
    void bridge.invoke<Prefs['profiles']>('profiles:add', name()).then((profiles) => setPrefsLocal((x) => (x ? { ...x, profiles } : x)))
    setName('')
  }
}

// ---- Privacy ---------------------------------------------------------------------------

const RANGES = [
  { id: 3_600_000, label: 'Last hour' },
  { id: 86_400_000, label: 'Today' },
  { id: 7 * 86_400_000, label: 'Last 7 days' },
  { id: 0, label: 'All time' },
]

function Privacy(): JSX.Element {
  const [keys, { refetch }] = createResource(() => bridge.invoke<{ keys: Record<string, 'env' | 'saved' | 'none'>; safeBrowsing: boolean }>('keys:status'))
  const [what, setWhat] = createSignal({ history: true, cookies: false, cache: true, downloads: false, tasks: false, sites: false })
  const [range, setRange] = createSignal(0)
  const [done, setDone] = createSignal('')
  const [wipe, setWipe] = createSignal(false)
  const clear = async () => {
    const since = range() ? Date.now() - range() : 0
    await bridge.invoke('data:clear', { ...what(), since })
    setDone('Cleared.')
    setTimeout(() => setDone(''), 2500)
  }
  return (
    <>
      <Group title="Safe Browsing" note="Brewse checks each page against Google's lists of deceptive and harmful sites, using a list kept on this Mac: the addresses you visit are not sent to Google.">
        <Row label="Warn me about dangerous sites" note={keys()?.keys['SAFE_BROWSING_API_KEY'] === 'none' ? 'Needs a Safe Browsing API key (Agent → Keys).' : keys()?.safeBrowsing ? 'On' : 'Starting…'}>
          <Toggle label="Safe Browsing" on={!!prefs()?.safeBrowsing} onChange={(safeBrowsing) => (setPref({ safeBrowsing }), setTimeout(refetch, 500))} />
        </Row>
      </Group>
      <Group title="Clear browsing data">
        <For
          each={
            [
              ['history', 'History', 'Pages you visited, and their pictures on the new tab page'],
              ['cookies', 'Cookies and site data', 'Signs you out of most sites'],
              ['cache', 'Cached images and files', ''],
              ['downloads', 'Download list', 'The files stay where they are'],
              ['tasks', 'Tasks', 'Everything you asked Brewse, and its answers'],
              ['sites', 'Site permissions and zoom', ''],
            ] as const
          }
        >
          {([key, label, note]) => (
            <Row label={label} note={note || undefined}>
              <Toggle label={label} on={what()[key]} onChange={(on) => setWhat({ ...what(), [key]: on })} />
            </Row>
          )}
        </For>
        <div class="st-actions">
          <Choice label="Time range" value={range()} options={RANGES} onChange={setRange} />
          <span class="st-gap" />
          <span class="st-done">{done()}</span>
          <button class="pill" onClick={() => void clear()}>
            Clear
          </button>
        </div>
      </Group>
      <Group title="Keep for" note="Older history and tasks are forgotten by themselves.">
        <Row label="History">
          <Choice
            label="Keep history"
            value={prefs()?.keepHistoryDays ?? 0}
            options={[
              { id: 30, label: '30 days' },
              { id: 90, label: '90 days' },
              { id: 365, label: 'A year' },
              { id: 0, label: 'Always' },
            ]}
            onChange={(keepHistoryDays) => setPref({ keepHistoryDays })}
          />
        </Row>
        <Row label="Tasks">
          <Choice
            label="Keep tasks"
            value={prefs()?.keepTasksDays ?? 0}
            options={[
              { id: 30, label: '30 days' },
              { id: 90, label: '90 days' },
              { id: 365, label: 'A year' },
              { id: 0, label: 'Always' },
            ]}
            onChange={(keepTasksDays) => setPref({ keepTasksDays })}
          />
        </Row>
      </Group>
      <Group title="Crash reports">
        <Row label="Send crash reports" note="Only a report of what crashed, with no pages or addresses. Off unless you turn it on.">
          <Toggle label="Send crash reports" on={!!prefs()?.sendCrashes} onChange={(sendCrashes) => setPref({ sendCrashes })} />
        </Row>
      </Group>
      <Group title="Delete everything" note="History, cookies, cache, tasks, saved passwords, site permissions and downloads list. Files on your Mac are not touched.">
        <div class="st-actions">
          <span class="st-gap" />
          <button
            class="pill danger"
            onMouseLeave={() => setWipe(false)}
            onClick={() => {
              if (!wipe()) return setWipe(true)
              void bridge.invoke('data:clear', { history: true, cookies: true, cache: true, tasks: true, downloads: true, passwords: true, sites: true }).then(() => setDone('Everything was deleted.'))
              setWipe(false)
            }}
          >
            {wipe() ? 'Delete everything? Click again' : 'Delete everything Brewse keeps'}
          </button>
        </div>
      </Group>
    </>
  )
}

// ---- Passwords -------------------------------------------------------------------------

interface Login {
  id: string
  origin: string
  username: string
  used: number
}

function Passwords(): JSX.Element {
  const [list, { refetch }] = createResource(() => bridge.invoke<Login[] | { error: string }>('pw:list'))
  const [shown, setShown] = createSignal<Record<string, string>>({})
  const [query, setQuery] = createSignal('')
  const [note, setNote] = createSignal('')
  const rows = () => {
    const l = list()
    if (!Array.isArray(l)) return []
    const q = query().toLowerCase()
    return l.filter((x) => !q || `${x.origin} ${x.username}`.toLowerCase().includes(q))
  }
  return (
    <Group title="Saved passwords" note="Encrypted with a key kept in your Mac's Keychain. Brewse offers to save a password when you sign in, and to fill it next time. The agent never sees them.">
      <Show when={!Array.isArray(list()) && list()}>
        <p class="st-note bad">{(list() as { error: string }).error}</p>
      </Show>
      <div class="st-add">
        <input placeholder="Search passwords" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        <button
          class="text-btn on"
          onClick={() =>
            void bridge.invoke<{ imported: number; found: number } | null>('pw:import-csv').then((r) => {
              if (r) setNote(`Imported ${r.imported} of ${r.found}.`)
              void refetch()
            })
          }
        >
          Import CSV…
        </button>
      </div>
      <Show when={note()}>
        <p class="st-note">{note()}</p>
      </Show>
      <Show when={rows().length} fallback={<p class="st-empty">No saved passwords.</p>}>
        <For each={rows()}>
          {(l) => (
            <Row label={host(l.origin)} note={l.username || '(no username)'}>
              <Show when={shown()[l.id]} fallback={<span class="st-secret">••••••••</span>}>
                <code class="st-secret">{shown()[l.id]}</code>
              </Show>
              <button
                class="text-btn"
                onClick={() => {
                  if (shown()[l.id]) return setShown({ ...shown(), [l.id]: '' })
                  void bridge.invoke<string | null>('pw:reveal', l.id).then((p) => p && setShown({ ...shown(), [l.id]: p }))
                }}
              >
                {shown()[l.id] ? 'Hide' : 'Show'}
              </button>
              <button class="text-btn" onClick={() => void bridge.invoke('pw:remove', l.id).then(() => refetch())}>
                Remove
              </button>
            </Row>
          )}
        </For>
      </Show>
    </Group>
  )
}

// ---- Site permissions ------------------------------------------------------------------

const PERMISSION_NAMES: Record<string, string> = {
  camera: 'Camera',
  microphone: 'Microphone',
  geolocation: 'Location',
  notifications: 'Notifications',
  'clipboard-read': 'Clipboard',
  midi: 'MIDI',
  'display-capture': 'Screen sharing',
  'idle-detection': 'Idle detection',
  'storage-access': 'Cross-site cookies',
  'window-management': 'Window management',
}

function Sites(): JSX.Element {
  const [list, { refetch }] = createResource(() => bridge.invoke<{ origin: string; permissions: Record<string, 'allow' | 'deny'> }[]>('sites:list'))
  return (
    <Group title="Site permissions" note="What you allowed or blocked when a site asked. A site you have not decided for asks again.">
      <Show when={list()?.length} fallback={<p class="st-empty">No sites yet.</p>}>
        <For each={list()}>
          {(site) => (
            <div class="st-site">
              <div class="st-site-head">
                <span>{host(site.origin)}</span>
                <button class="text-btn" onClick={() => void bridge.invoke('sites:forget', site.origin).then(() => refetch())}>
                  Reset
                </button>
              </div>
              <For each={Object.entries(site.permissions)}>
                {([permission, decision]) => (
                  <Row label={PERMISSION_NAMES[permission] ?? permission}>
                    <Choice
                      label={permission}
                      value={decision}
                      options={[
                        { id: 'allow', label: 'Allow' },
                        { id: 'deny', label: 'Block' },
                      ]}
                      onChange={(d) => void bridge.invoke('sites:decide', { origin: site.origin, permission, decision: d }).then(() => refetch())}
                    />
                  </Row>
                )}
              </For>
            </div>
          )}
        </For>
      </Show>
    </Group>
  )
}

// ---- Extensions ------------------------------------------------------------------------

interface Ext {
  id: string
  name: string
  version: string
  source: 'webstore' | 'unpacked'
  enabled: boolean
  limits: string[]
}

function Extensions(): JSX.Element {
  const [list, { refetch }] = createResource(() => bridge.invoke<Ext[]>('ext:list'))
  const [input, setInput] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  const install = async () => {
    setBusy(true)
    setError('')
    try {
      await bridge.invoke('ext:install', input().trim())
      setInput('')
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    }
    setBusy(false)
    void refetch()
  }
  return (
    <Group title="Extensions" note="Chrome extensions that work through content scripts, storage and network rules run here. Brewse has no toolbar buttons or popups for extensions yet, so those parts of an extension do not show.">
      <div class="st-add">
        <input placeholder="Chrome Web Store link or extension ID" value={input()} onInput={(e) => setInput(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && input().trim() && void install()} />
        <button class="text-btn on" disabled={!input().trim() || busy()} onClick={() => void install()}>
          {busy() ? 'Installing…' : 'Install'}
        </button>
        <button class="text-btn" onClick={() => void bridge.invoke('ext:load-unpacked').then(() => refetch()).catch((e) => setError(String((e as Error).message)))}>
          Load unpacked…
        </button>
      </div>
      <Show when={error()}>
        <p class="st-note bad">{error()}</p>
      </Show>
      <Show when={list()?.length} fallback={<p class="st-empty">No extensions installed.</p>}>
        <For each={list()}>
          {(x) => (
            <div class="st-site">
              <Row label={`${x.name} ${x.version}`} note={x.limits.length ? `Won't work here: ${x.limits.join(', ')}` : x.source === 'unpacked' ? 'Loaded from a folder' : 'From the Chrome Web Store'}>
                <Toggle label={`Enable ${x.name}`} on={x.enabled} onChange={(enabled) => void bridge.invoke('ext:enable', { id: x.id, enabled }).then(() => refetch())} />
                <button class="text-btn" onClick={() => void bridge.invoke('ext:remove', x.id).then(() => refetch())}>
                  Remove
                </button>
              </Row>
            </div>
          )}
        </For>
      </Show>
    </Group>
  )
}

// ---- Import ----------------------------------------------------------------------------

interface Source {
  id: string
  name: string
  available: boolean
  profiles: string[]
}

function Import(): JSX.Element {
  const [sources] = createResource(() => bridge.invoke<Source[]>('import:sources'))
  const [chosen, setChosen] = createSignal<string | null>(null)
  const [profile, setProfile] = createSignal<string | undefined>()
  const [what, setWhat] = createSignal({ bookmarks: true, history: true })
  const [busy, setBusy] = createSignal(false)
  const [result, setResult] = createSignal<{ bookmarks: number; history: number; warnings: string[] } | null>(null)
  const available = () => (sources() ?? []).filter((s) => s.available)
  const source = () => available().find((s) => s.id === (chosen() ?? available()[0]?.id))
  const run = async () => {
    const s = source()
    if (!s) return
    setBusy(true)
    setResult(null)
    try {
      setResult(await bridge.invoke('import:run', { id: s.id, ...what(), profile: profile() }))
    } catch (e) {
      setResult({ bookmarks: 0, history: 0, warnings: [(e as Error).message] })
    }
    setBusy(false)
  }
  return (
    <>
      <Group title="Import from another browser" note="Bookmarks and history are copied in. Nothing is changed in the other browser.">
        <Show when={available().length} fallback={<p class="st-empty">No other browsers found on this Mac.</p>}>
          <Row label="From">
            <Choice label="Browser" value={source()?.id ?? ''} options={available().map((s) => ({ id: s.id, label: s.name }))} onChange={(id) => (setChosen(id), setProfile(undefined))} />
          </Row>
          <Show when={(source()?.profiles.length ?? 0) > 1}>
            <Row label="Profile">
              <Choice label="Profile" value={profile() ?? source()!.profiles[0]} options={source()!.profiles.map((p) => ({ id: p, label: p }))} onChange={setProfile} />
            </Row>
          </Show>
          <Row label="Bookmarks">
            <Toggle label="Bookmarks" on={what().bookmarks} onChange={(bookmarks) => setWhat({ ...what(), bookmarks })} />
          </Row>
          <Row label="History">
            <Toggle label="History" on={what().history} onChange={(history) => setWhat({ ...what(), history })} />
          </Row>
          <div class="st-actions">
            <span class="st-done">{result() ? `Imported ${result()!.bookmarks} bookmarks and ${result()!.history} pages of history.` : ''}</span>
            <span class="st-gap" />
            <button class="pill" disabled={busy() || (!what().bookmarks && !what().history)} onClick={() => void run()}>
              {busy() ? 'Importing…' : 'Import'}
            </button>
          </div>
          <For each={result()?.warnings ?? []}>{(w) => <p class="st-note">{w}</p>}</For>
        </Show>
      </Group>
      <Group title="Passwords" note="Export your passwords from the other browser or your password manager as a CSV file, then import it under Passwords. Delete the CSV afterwards: it is not encrypted.">
        <Row label="Import a CSV of passwords">
          <button class="text-btn on" onClick={() => setSection('passwords')}>
            Go to Passwords
          </button>
        </Row>
      </Group>
    </>
  )
}

// ---- Agent -----------------------------------------------------------------------------

interface TrustRow {
  site: string
  kind: string
  shadow_n: number
  shadow_miss: number
  granted: number
  progress: number
}
interface Routine {
  name: string
  description: string
  every_minutes: number | null
  steps: string
}

const KEY_LABELS: Record<string, { label: string; note: string; placeholder: string }> = {
  ANTHROPIC_API_KEY: { label: 'Anthropic', note: 'Without it, Brewse uses Claude Code signed in on this Mac.', placeholder: 'sk-ant-…' },
  JEV_API_KEY: { label: 'Jev (TypeSafe)', note: 'Makes small judgments in half a second. Without it Claude does them.', placeholder: 'jev_…' },
  SAFE_BROWSING_API_KEY: { label: 'Google Safe Browsing', note: 'For warnings about dangerous sites.', placeholder: 'AIza…' },
}

function Agent(): JSX.Element {
  const [info] = createResource(() => core<{ claudePath: string | null; apiKey: boolean; jev: boolean }>('agent.info'))
  const [keys, { refetch: refetchKeys }] = createResource(() => bridge.invoke<{ keys: Record<string, 'env' | 'saved' | 'none'> }>('keys:status'))
  const [trust] = createResource(() => core<{ rows: TrustRow[]; jev: { available: boolean; calls: number; avgMs: number } }>('trust.summary'))
  const [routines] = createResource(() => core<Routine[]>('routines.list'))
  const [blocked, { mutate }] = createResource(() => core<string[]>('settings.get', { key: 'blocked_sites', fallback: [] }))
  const [draft, setDraft] = createSignal('')
  const [editing, setEditing] = createSignal<string | null>(null)
  const [value, setValue] = createSignal('')
  const save = (list: string[]) => {
    mutate(list)
    void core('settings.set', { key: 'blocked_sites', value: list })
  }
  const add = () => {
    const site = draft().trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')
    if (!site || blocked()?.includes(site)) return
    save([...(blocked() ?? []), site])
    setDraft('')
  }
  const saveKey = async (name: string, v: string | null) => {
    await bridge.invoke('keys:set', { name, value: v })
    setEditing(null)
    setValue('')
    void refetchKeys()
  }
  return (
    <>
      <Group title="Keys" note="Kept encrypted, with a key in your Mac's Keychain. A key set in a .env file takes precedence.">
        <For each={Object.entries(KEY_LABELS)}>
          {([name, k]) => (
            <Row label={k.label} note={keys()?.keys[name] === 'env' ? 'Set in .env' : keys()?.keys[name] === 'saved' ? 'Saved' : k.note}>
              <Show
                when={editing() === name}
                fallback={
                  <>
                    <button class="text-btn" disabled={keys()?.keys[name] === 'env'} onClick={() => setEditing(name)}>
                      {keys()?.keys[name] === 'saved' ? 'Change' : 'Add key'}
                    </button>
                    <Show when={keys()?.keys[name] === 'saved'}>
                      <button class="text-btn" onClick={() => void saveKey(name, null)}>
                        Remove
                      </button>
                    </Show>
                  </>
                }
              >
                <input class="st-key" type="password" placeholder={k.placeholder} value={value()} onInput={(e) => setValue(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && value().trim() && void saveKey(name, value())} ref={(el) => queueMicrotask(() => el.focus())} />
                <button class="text-btn on" disabled={!value().trim()} onClick={() => void saveKey(name, value())}>
                  Save
                </button>
                <button class="text-btn" onClick={() => setEditing(null)}>
                  Cancel
                </button>
              </Show>
            </Row>
          )}
        </For>
        <Row label="Claude" note={info()?.apiKey ? 'Using an API key' : info()?.claudePath ? 'Using Claude Code on this Mac' : info() ? 'Not found: install Claude Code, or add an Anthropic key' : '…'} />
      </Group>

      <Group title="Blocked sites" note="The agent cannot read or act on these sites. You can still browse them yourself.">
        <For each={blocked() ?? []}>
          {(site) => (
            <Row label={site}>
              <button class="text-btn" onClick={() => save((blocked() ?? []).filter((s) => s !== site))}>
                Remove
              </button>
            </Row>
          )}
        </For>
        <div class="st-add">
          <input placeholder="bank.example.com" value={draft()} onInput={(e) => setDraft(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button class="text-btn on" disabled={!draft().trim()} onClick={add}>
            Block
          </button>
        </div>
      </Group>

      <Group title="Jev's record" note="When Claude picks a control itself, Jev is asked the same question in the background and scored. Balanced mode lets Jev take a kind of step on a site only after a long clean record there.">
        <Show when={(trust()?.rows.filter((r) => r.site !== '*').length ?? 0) > 0} fallback={<p class="st-empty">Nothing yet. This fills in as the agent works.</p>}>
          <For each={trust()!.rows.filter((r) => r.site !== '*')}>
            {(r) => (
              <Row label={`${r.site} · ${r.kind}`} note={r.granted ? 'Earned' : `${r.shadow_n - r.shadow_miss} of ${r.shadow_n} agreed`}>
                <div class="meter">
                  <div class="meter-fill" style={{ width: `${Math.round((r.granted ? 1 : r.progress) * 100)}%` }} />
                </div>
              </Row>
            )}
          </For>
        </Show>
      </Group>

      <Group title="Saved routines">
        <Show when={(routines()?.length ?? 0) > 0} fallback={<p class="st-empty">None yet. After a task succeeds, ask Brewse to save it as a routine.</p>}>
          <For each={routines()!}>{(r) => <Row label={r.name} note={`${JSON.parse(r.steps).length} steps${r.every_minutes ? `, every ${r.every_minutes} min` : ''}${r.description ? ` · ${r.description}` : ''}`} />}</For>
        </Show>
      </Group>
    </>
  )
}

// ---- About -----------------------------------------------------------------------------

interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'disabled'
  version?: string
  percent?: number
  error?: string
}

function About(): JSX.Element {
  const [info] = createResource(() => bridge.invoke<{ version: string }>('app:info'))
  const [update, setUpdate] = createSignal<UpdateState>({ status: 'idle' })
  onMount(() => {
    void bridge.invoke<UpdateState>('update:state').then(setUpdate)
    bridge.on('update:state', setUpdate)
  })
  const words = (): string => {
    const u = update()
    switch (u.status) {
      case 'disabled':
        return 'Updates are checked in installed copies of Brewse only.'
      case 'checking':
        return 'Checking for updates…'
      case 'available':
      case 'downloading':
        return `Downloading ${u.version ?? 'an update'}${u.percent ? ` (${Math.round(u.percent)}%)` : ''}…`
      case 'ready':
        return `${u.version ?? 'An update'} is ready.`
      case 'error':
        return `Could not check for updates: ${u.error ?? 'unknown error'}`
      default:
        return 'Brewse is up to date.'
    }
  }
  return (
    <>
      <Group title={`Brewse ${info()?.version ?? ''}`}>
        <Row label={words()}>
          <Show when={update().status === 'ready'} fallback={<button class="text-btn" disabled={update().status === 'disabled' || update().status === 'checking'} onClick={() => bridge.invoke('update:check')}>Check now</button>}>
            <button class="pill" onClick={() => bridge.invoke('update:install')}>
              Restart to update
            </button>
          </Show>
        </Row>
        <Row label="Update channel" note="Beta gets new versions first. A change applies the next time Brewse starts.">
          <Choice
            label="Update channel"
            value={prefs()?.updateChannel ?? 'latest'}
            options={[
              { id: 'latest', label: 'Stable' },
              { id: 'beta', label: 'Beta' },
            ]}
            onChange={(updateChannel) => setPref({ updateChannel })}
          />
        </Row>
      </Group>
      <Group title="Troubleshooting">
        <Row label="Logs" note="What went wrong, kept on this Mac. Addresses are cut down to the site.">
          <button class="text-btn" onClick={() => bridge.invoke('app:logs')}>
            Show in Finder
          </button>
        </Row>
      </Group>
    </>
  )
}

export function Settings(): JSX.Element {
  return (
    <div class="library settings-page">
      <nav class="lib-nav" aria-label="Settings">
        <div class="lib-nav-title">Settings</div>
        <For each={SECTIONS}>
          {(s) => (
            <button classList={{ on: section() === s.id }} aria-current={section() === s.id} onClick={() => setSection(s.id)}>
              {s.label}
            </button>
          )}
        </For>
      </nav>
      <section class="lib-main">
        <div class="lib-scroll st-scroll">
          <h1 class="st-title">{SECTIONS.find((s) => s.id === section())?.label}</h1>
          <Switch>
            <Match when={section() === 'general'}>
              <General />
            </Match>
            <Match when={section() === 'privacy'}>
              <Privacy />
            </Match>
            <Match when={section() === 'passwords'}>
              <Passwords />
            </Match>
            <Match when={section() === 'sites'}>
              <Sites />
            </Match>
            <Match when={section() === 'extensions'}>
              <Extensions />
            </Match>
            <Match when={section() === 'import'}>
              <Import />
            </Match>
            <Match when={section() === 'agent'}>
              <Agent />
            </Match>
            <Match when={section() === 'about'}>
              <About />
            </Match>
          </Switch>
        </div>
      </section>
    </div>
  )
}
