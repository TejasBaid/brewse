import type { JSX } from 'solid-js'

const base = (path: JSX.Element, size = 16, stroke = 1.6) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={stroke} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {path}
  </svg>
)

export const Icon = {
  back: () => base(<path d="M15 5l-7 7 7 7" />),
  forward: () => base(<path d="M9 5l7 7-7 7" />),
  reload: () => base(<><path d="M20 12a8 8 0 1 1-2.6-5.9" /><path d="M20 4v5h-5" /></>),
  stop: () => base(<path d="M6 6l12 12M18 6L6 18" />),
  close: () => base(<path d="M7 7l10 10M17 7L7 17" />, 14),
  sidebar: () => base(<><rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M9.5 4.5v15" /></>),
  chevron: () => base(<path d="M9 6l6 6-6 6" />, 12, 2),
  down: () => base(<><path d="M12 4v11" /><path d="M7 11l5 5 5-5" /><path d="M5 20h14" /></>, 15),
  speaker: () => base(<><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" /><path d="M15.5 9a4 4 0 0 1 0 6" /><path d="M18 6.5a7.5 7.5 0 0 1 0 11" /></>, 13),
  muted: () => base(<><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" /><path d="M16 9.5l5 5M21 9.5l-5 5" /></>, 13),
  key: () => base(<><circle cx="8" cy="15" r="4" /><path d="M11 12l8-8M16 7l2 2M14 9l2 2" /></>, 14),
  search: () => base(<><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>, 15),
  up: () => base(<path d="M6 15l6-6 6 6" />, 14),
  downChevron: () => base(<path d="M6 9l6 6 6-6" />, 14),
  star: () => base(<path d="M12 4l2.5 5.2 5.6.8-4.1 4 1 5.6L12 17l-5 2.6 1-5.6-4.1-4 5.6-.8z" />, 14),
  lock: () => base(<><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>, 13),
  pin: () => base(<><path d="M9 4h6l-1 6 3 3H7l3-3z" /><path d="M12 13v7" /></>, 13),
  clock: () => base(<><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>, 15),
  folder: () => base(<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />, 15),
  arrow: () => base(<><path d="M5 12h14" /><path d="M13 6l6 6-6 6" /></>, 14),
  spark: () => base(<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" />, 15),
  globe: () => base(<><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17" /></>, 15),
}
