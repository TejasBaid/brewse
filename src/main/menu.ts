import { Menu, app, type MenuItemConstructorOptions } from 'electron'
import type { Actions } from './index'
import type { Shell } from './shell'
import type { TabManager } from './tabs'

interface MenuWin {
  shell: Shell
  tabs: TabManager
  private: boolean
  profile: string
  actions: Actions
}

interface MenuDeps<W extends MenuWin> {
  focused: () => W | undefined
  openWindow: (opts: { private?: boolean; profile?: string }) => void
  reopenWindow: () => void
  profiles: () => { id: string; name: string }[]
  exportPdf: (w: W) => void
  moveToNewWindow: (w: W) => void
  bookmark: (w: W) => void
}

/**
 * The menu bar. Every item acts on the window the user is in, so it is built once
 * and asks for that window each time it is used. Shortcuts follow Safari and Chrome.
 */
export function installMenu<W extends MenuWin>(deps: MenuDeps<W>): void {
  const on = (fn: (w: W) => void) => () => {
    const w = deps.focused()
    if (w) fn(w)
  }
  /** The same, for the tab in view: only in the page view, and only a tab with a page in it. */
  const onPage = (fn: (w: W, id: string) => void) =>
    on((w) => {
      const id = w.tabs.activeId
      if (id && w.shell.layout.mode === 'browse') fn(w, id)
    })
  const cycle = (dir: 1 | -1) =>
    on((w) => {
      const { tabs: list, activeId } = w.tabs.state()
      const visible = list.filter((t) => t.owner === 'user' || t.id === activeId)
      if (visible.length < 2) return
      const i = visible.findIndex((t) => t.id === activeId)
      w.tabs.activate(visible[(i + dir + visible.length) % visible.length].id)
    })
  const profiles = deps.profiles()

  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: on((w) => w.actions.settings()) },
        { label: 'Make Brewse Your Default Browser…', click: on((w) => w.actions.settings('general')) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'Cmd+T', click: on((w) => w.actions.newTab()) },
        { label: 'New Window', accelerator: 'Cmd+N', click: on((w) => deps.openWindow({ profile: w.private ? undefined : w.profile })) },
        { label: 'New Private Window', accelerator: 'Shift+Cmd+N', click: () => deps.openWindow({ private: true }) },
        ...(profiles.length
          ? [
              {
                label: 'New Window in Profile',
                submenu: [{ label: 'Personal', click: () => deps.openWindow({}) }, ...profiles.map((p) => ({ label: p.name, click: () => deps.openWindow({ profile: p.id }) }))],
              } as MenuItemConstructorOptions,
            ]
          : []),
        { type: 'separator' },
        { label: 'Ask Brewse…', accelerator: 'Cmd+K', click: on((w) => w.actions.ask()) },
        { label: 'Open Location…', accelerator: 'Cmd+L', click: on((w) => w.actions.address()) },
        { type: 'separator' },
        {
          label: 'Close Tab',
          accelerator: 'Cmd+W',
          click: on((w) => {
            if (w.shell.overlayOpen) w.shell.hideOverlay()
            else if (w.shell.layout.mode !== 'browse' && w.shell.layout.mode !== 'chat') w.shell.setLayout({ mode: 'browse' })
            else if (w.tabs.activeId) w.tabs.close(w.tabs.activeId)
          }),
        },
        { label: 'Close Window', accelerator: 'Shift+Cmd+W', click: on((w) => w.shell.win.close()) },
        { label: 'Reopen Closed Tab', accelerator: 'Shift+Cmd+T', click: on((w) => (w.tabs.reopen() ? undefined : deps.reopenWindow())) },
        { type: 'separator' },
        { label: 'Save Page As…', accelerator: 'Cmd+S', click: onPage((w, id) => w.tabs.get(id)?.view?.webContents.downloadURL(w.tabs.get(id)!.view!.webContents.getURL())) },
        { label: 'Export as PDF…', click: onPage((w) => deps.exportPdf(w)) },
        { type: 'separator' },
        { label: 'Print…', accelerator: 'Cmd+P', click: onPage((w, id) => w.tabs.get(id)?.view?.webContents.print()) },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find…', accelerator: 'Cmd+F', click: on((w) => w.actions.find()) },
        { label: 'Find Next', accelerator: 'Cmd+G', click: on((w) => w.shell.ui.webContents.send('find:step', { forward: true })) },
        { label: 'Find Previous', accelerator: 'Shift+Cmd+G', click: on((w) => w.shell.ui.webContents.send('find:step', { forward: false })) },
        { type: 'separator' },
        { role: 'startSpeaking' },
        { role: 'stopSpeaking' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload Page', accelerator: 'Cmd+R', click: onPage((w, id) => w.tabs.reload(id)) },
        { label: 'Reload Ignoring Cache', accelerator: 'Shift+Cmd+R', click: onPage((w, id) => w.tabs.reload(id, true)) },
        { label: 'Stop', accelerator: 'Cmd+.', click: onPage((w, id) => w.tabs.stop(id)) },
        { type: 'separator' },
        { label: 'All Tabs', accelerator: 'Shift+Cmd+\\', click: on((w) => w.actions.overview()) },
        { label: 'Tasks', accelerator: 'Shift+Cmd+K', click: on((w) => w.actions.tasks()) },
        { label: 'Conversation Beside Page', accelerator: 'Cmd+J', click: on((w) => w.actions.togglePanel()) },
        { type: 'separator' },
        { label: 'Actual Size', accelerator: 'Cmd+0', click: onPage((w, id) => w.tabs.zoom(id, 0)) },
        { label: 'Zoom In', accelerator: 'Cmd+Plus', click: onPage((w, id) => w.tabs.zoom(id, 0.5)) },
        { label: 'Zoom In', accelerator: 'Cmd+=', visible: false, acceleratorWorksWhenHidden: true, click: onPage((w, id) => w.tabs.zoom(id, 0.5)) },
        { label: 'Zoom Out', accelerator: 'Cmd+-', click: onPage((w, id) => w.tabs.zoom(id, -0.5)) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'History',
      submenu: [
        { label: 'Back', accelerator: 'Cmd+[', click: onPage((w, id) => w.tabs.back(id)) },
        { label: 'Forward', accelerator: 'Cmd+]', click: onPage((w, id) => w.tabs.forward(id)) },
        { type: 'separator' },
        { label: 'Show All History', accelerator: 'Cmd+Y', click: on((w) => w.actions.library('history')) },
        { label: 'Clear History…', click: on((w) => w.actions.settings('privacy')) },
      ],
    },
    {
      label: 'Bookmarks',
      submenu: [
        { label: 'Bookmark This Page', accelerator: 'Cmd+D', click: onPage((w) => deps.bookmark(w)) },
        { label: 'Show Bookmarks', accelerator: 'Alt+Cmd+B', click: on((w) => w.actions.library('bookmarks')) },
        { type: 'separator' },
        { label: 'Import From Another Browser…', click: on((w) => w.actions.settings('import')) },
      ],
    },
    {
      label: 'Develop',
      submenu: [
        { label: 'View Page Source', accelerator: 'Alt+Cmd+U', click: onPage((w, id) => w.tabs.create({ url: `view-source:${w.tabs.info(id)?.url ?? ''}` })) },
        { label: 'Developer Tools', accelerator: 'Alt+Cmd+I', click: onPage((w, id) => w.tabs.get(id)?.view?.webContents.openDevTools({ mode: 'detach' })) },
        { type: 'separator' },
        { label: 'Inspect Brewse UI', accelerator: 'Ctrl+Alt+Cmd+U', click: on((w) => w.shell.ui.webContents.openDevTools({ mode: 'detach' })) },
        { label: 'Show Logs', click: on((w) => w.actions.settings('about')) },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { label: 'Show Next Tab', accelerator: 'Ctrl+Tab', click: cycle(1) },
        { label: 'Show Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: cycle(-1) },
        { label: 'Show Next Tab', accelerator: 'Shift+Cmd+]', visible: false, acceleratorWorksWhenHidden: true, click: cycle(1) },
        { label: 'Show Previous Tab', accelerator: 'Shift+Cmd+[', visible: false, acceleratorWorksWhenHidden: true, click: cycle(-1) },
        { label: 'Show Next Tab', accelerator: 'Alt+Cmd+Right', visible: false, acceleratorWorksWhenHidden: true, click: cycle(1) },
        { label: 'Show Previous Tab', accelerator: 'Alt+Cmd+Left', visible: false, acceleratorWorksWhenHidden: true, click: cycle(-1) },
        { label: 'Move Tab to New Window', click: on((w) => deps.moveToNewWindow(w)) },
        {
          label: 'Pin Tab',
          click: onPage((w, id) => w.tabs.setPinned(id, !w.tabs.info(id)?.pinned)),
        },
        {
          label: 'Mute Tab',
          click: onPage((w, id) => w.tabs.setMuted(id, !w.tabs.info(id)?.muted)),
        },
        { type: 'separator' },
        ...Array.from({ length: 9 }, (_, i): MenuItemConstructorOptions => ({
          label: `Tab ${i + 1}`,
          accelerator: `Cmd+${i + 1}`,
          click: on((w) => {
            const user = w.tabs.state().tabs.filter((t) => t.owner === 'user')
            const target = i === 8 ? user[user.length - 1] : user[i]
            if (target) w.tabs.activate(target.id)
          }),
        })),
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
