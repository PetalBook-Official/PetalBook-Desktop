// What the list of downloads and the shell say to each other. The page gets
// ready words, never a path or an address, and names a download by its id alone.
export const listChannel = 'petalbook:downloads'
// Shell to page: a List each time something changed.
export const listChanged = 'petalbook:downloads-changed'
// Shell to page: close with a transition, then ask for 'closed'.
export const listClosing = 'petalbook:downloads-closing'

export type RowAction = 'pause' | 'resume' | 'cancel' | 'open' | 'show' | 'remove'

export interface Row {
  id: string
  name: string
  state: 'running' | 'paused' | 'waiting' | 'disconnected' | 'saving' | 'done' | 'failed'
  // One line under the name, and a second one when there is more to say.
  line: string
  note?: string
  // 0 to 1; null while it cannot be known; not there when no bar is shown.
  progress?: number | null
  // The label is seen, the name is read out and holds the file's name.
  actions: { id: RowAction; label: string; name: string }[]
}

export interface List {
  rows: Row[]
  // Whether anything can be cleared.
  clearable: boolean
}

// The fixed words, asked for once.
export interface ListWords {
  lang: 'en-US' | 'zh-CN' | 'zh-TW'
  title: string
  empty: string
  clear: string
  close: string
}

// Page to shell: invoke(listChannel, ask, value).
//   'info'             -> { words: ListWords, list: List }
//   'act', [id, act]   -> the Row once it is done, null when it is gone
//   'clear'            -> null
//   'height', number   -> null: how high the page is, in CSS px, its margin included
//   'close'            -> null: Escape or the close button
//   'closed'           -> null: the closing transition has ended
export type Ask = 'info' | 'act' | 'clear' | 'height' | 'close' | 'closed'
