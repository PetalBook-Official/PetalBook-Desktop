import type { List, ListWords, Row, RowAction } from '../shared/downloads.ts'

declare const petalbookDownloads: {
  info(): Promise<{ words: ListWords; list: List }>
  // Answered when it is done, with the row as it then is.
  act(id: string, action: RowAction): Promise<Row | null>
  clear(): Promise<void>
  height(height: number): Promise<void>
  close(): Promise<void>
  closed(): Promise<void>
  onChanged(handler: (list: List) => void): void
  onClosing(handler: () => void): void
}

type Action = Row['actions'][number]

interface Item {
  li: HTMLLIElement
  inner: HTMLElement
  stem: HTMLElement
  tail: HTMLElement
  line: HTMLElement
  note: HTMLElement
  tools: HTMLElement
  words: HTMLElement
  bar: HTMLElement | null
  buttons: Map<string, HTMLButtonElement>
  state: Row['state']
  // What was last spoken of its end.
  said: string
}

const element = (id: string) => document.getElementById(id) as HTMLElement
const card = element('card')
const header = element('header')
const rows = element('rows')
const empty = element('empty')
const clear = element('clear') as HTMLButtonElement
const close = element('close') as HTMLButtonElement
const items = new Map<string, Item>()
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const time = (ms: number) => (reduced.matches ? 0 : ms)

const paths: Partial<Record<RowAction | 'close', string>> = {
  pause: 'M6 4v8M10 4v8',
  resume: 'M5.5 3.8 12 8l-6.5 4.2z',
  cancel: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  remove: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
}

function icon(name: keyof typeof paths): SVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', paths[name]!)
  svg.append(path)
  return svg
}

function make(tag: string, name: string): HTMLElement {
  const made = document.createElement(tag)
  made.className = name
  return made
}

// Nothing is written that has not changed: a screen reader and a selection
// would notice.
function write(into: HTMLElement, text: string): void {
  if (into.textContent !== text) into.textContent = text
}
function set(on: Element, name: string, value: string | null): void {
  if (value === null) on.removeAttribute(name)
  else if (on.getAttribute(name) !== value) on.setAttribute(name, value)
}

const rightToLeft = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u

// The end that stays in sight: the extension and a little before it.
function ends(name: string): [string, string] {
  // Cut inside, a name written from the right would be shown in the wrong order
  // and its letters no longer joined: only a plain extension is set apart.
  if (rightToLeft.test(name)) {
    // Both of a compressed archive's.
    const extension = /(?<=.)(\.tar\.(gz|xz|bz2|zst)|\.[A-Za-z0-9]{1,11})$/i.exec(name)?.[0] ?? ''
    return [name.slice(0, name.length - extension.length), extension]
  }
  const letters = Array.from(new Intl.Segmenter().segment(name), (s) => s.segment)
  const dot = letters.lastIndexOf('.')
  const extension = dot > 0 && letters.length - dot <= 12 ? letters.length - dot : 0
  const cut = Math.max(0, letters.length - extension - 6)
  return [letters.slice(0, cut).join(''), letters.slice(cut).join('')]
}

function newItem(id: string): Item {
  const li = document.createElement('li')
  li.setAttribute('role', 'listitem')
  // Not a stop of Tab: only a place for the keyboard when its button goes.
  li.tabIndex = -1
  const inner = make('div', 'row')
  const name = make('div', 'name')
  const item: Item = {
    li,
    inner,
    stem: make('span', 'stem'),
    tail: make('span', 'tail'),
    line: make('div', 'line'),
    note: make('div', 'note'),
    tools: make('div', 'tools'),
    words: make('div', 'words'),
    bar: null,
    buttons: new Map(),
    state: 'running',
    said: '',
  }
  // Each part finds its own direction, apart from the other.
  item.stem.dir = item.tail.dir = 'auto'
  name.append(item.stem, item.tail)
  // The words first: Tab meets Open and Show before the buttons at the right.
  inner.append(name, item.line, item.note, item.words, item.tools)
  li.append(inner)
  li.dataset.id = id
  return item
}

// Pause and resume are one button, which so keeps the keyboard.
const slot = (action: RowAction): string => (action === 'pause' || action === 'resume' ? 'toggle' : action)

function fill(button: HTMLButtonElement, action: Action): void {
  const words = action.id === 'open' || action.id === 'show'
  if (button.dataset.action !== action.id) {
    button.dataset.action = action.id
    button.className = words ? 'text' : 'icon'
    if (!words) button.replaceChildren(icon(action.id))
  }
  if (words) write(button, action.label)
  set(button, 'title', action.label)
  set(button, 'aria-label', action.name)
}

function update(item: Item, row: Row): void {
  item.state = row.state
  item.li.dataset.state = row.state
  const [stem, tail] = ends(row.name)
  write(item.stem, stem)
  write(item.tail, tail)
  item.stem.hidden = !stem
  set(item.stem.parentElement!, 'title', row.name)
  write(item.line, row.line)
  write(item.note, row.note ?? '')

  if (row.progress === undefined) {
    item.bar?.remove()
    item.bar = null
  } else {
    if (!item.bar) {
      item.bar = make('div', 'bar')
      item.bar.setAttribute('role', 'progressbar')
      item.bar.setAttribute('aria-valuemin', '0')
      item.bar.setAttribute('aria-valuemax', '100')
      item.bar.append(make('div', 'fill'))
      item.words.before(item.bar)
    }
    const share = row.progress === null ? null : Math.min(1, Math.max(0, row.progress))
    set(item.bar, 'aria-label', row.name)
    set(item.bar, 'aria-valuenow', share === null ? null : String(Math.floor(share * 100)))
    item.bar.classList.toggle('unknown', share === null)
    ;(item.bar.firstChild as HTMLElement).style.width = share === null ? '' : `${share * 100}%`
  }

  const wanted = new Set(row.actions.map((a) => slot(a.id)))
  for (const [key, button] of item.buttons) {
    if (wanted.has(key)) continue
    button.remove()
    item.buttons.delete(key)
  }
  // The shell gives them in the order they are seen, and Tab meets them.
  const last = new Map<HTMLElement, HTMLElement>()
  for (const action of row.actions) {
    const key = slot(action.id)
    let button = item.buttons.get(key)
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      const made = button
      made.addEventListener('click', () => void press(item, made.dataset.action as RowAction))
      item.buttons.set(key, button)
    }
    fill(button, action)
    const box = action.id === 'open' || action.id === 'show' ? item.words : item.tools
    const before = last.get(box)
    const place = before ? before.nextSibling : box.firstChild
    // A button that is moved loses the keyboard, so only one out of place is.
    if (place !== button) box.insertBefore(button, place)
    last.set(box, button)
  }
}

function enter(li: HTMLElement): void {
  if (reduced.matches) return
  li.animate([{ height: '0px', opacity: 0 }, { height: `${li.offsetHeight}px`, opacity: 1 }], { duration: time(200), easing: 'ease-out' })
}

function leave(li: HTMLElement): void {
  li.inert = true
  li.setAttribute('aria-hidden', 'true')
  const gone = () => {
    if (!li.isConnected) return
    li.remove()
    empty.hidden = rows.childElementCount > 0
    measure()
  }
  if (reduced.matches) return gone()
  const away = li.animate([{ height: `${li.offsetHeight}px`, opacity: 1 }, { height: '0px', opacity: 0, borderTopWidth: '0px' }], {
    duration: 150,
    easing: 'ease-in',
    fill: 'forwards',
  })
  void away.finished.then(gone)
  // A page that is not drawn, as in a minimized window, may never finish one.
  setTimeout(gone, 300)
}

// Open, Show and Resume may change no more than a note, or nothing: then what
// the row says is spoken. A line that changes is told of as an end.
async function press(item: Item, action: RowAction): Promise<void> {
  const before = item.line.textContent
  const row = await petalbookDownloads.act(item.li.dataset.id!, action)
  if (action !== 'open' && action !== 'show' && action !== 'resume') return
  // Only Resume sets a note; for the others the line says why.
  if (row?.line === before) say(`${row.name}, ${(action === 'resume' && row.note) || row.line}`)
}

// What a screen reader is told of: an end, never the way there, and why a press
// did nothing. A live region is heard only of what changes once it is there, and
// each change takes the place of the one before: the words are gathered for a
// moment, the first ones while the page comes to be.
let unsaid: string[] = []
let gathering: ReturnType<typeof setTimeout> | undefined
function say(text: string): void {
  unsaid.push(text)
  gathering ??= setTimeout(() => {
    gathering = undefined
    element('news').replaceChildren(
      ...unsaid.map((text) => {
        const said = document.createElement('p')
        said.textContent = text
        return said
      }),
    )
    unsaid = []
  }, 200)
}

// An end that has not been spoken yet. What had finished before the list opened
// is no news; a failure may be why it opened.
function ended(item: Item, row: Row, first: boolean): void {
  if (row.state !== 'done' && row.state !== 'failed') return void (item.said = '')
  const text = `${row.name}, ${row.line}`
  if (text !== item.said && !(first && row.state === 'done')) say(text)
  item.said = text
}

function render(list: List, first: boolean): void {
  const focused = document.activeElement as HTMLElement | null
  const held = focused?.closest('li') ?? null
  // Where the keyboard goes should its row go.
  const order = [...rows.children].filter((li) => !(li as HTMLElement).inert) as HTMLElement[]

  const ids = new Set(list.rows.map((row) => row.id))
  for (const [id, item] of items) {
    if (ids.has(id)) continue
    items.delete(id)
    leave(item.li)
  }
  let previous: HTMLElement | null = null
  for (const row of list.rows) {
    let item = items.get(row.id)
    const added = !item
    if (!item) items.set(row.id, (item = newItem(row.id)))
    update(item, row)
    ended(item, row, first)
    // Rows on their way out stay where they are.
    let place: ChildNode | null = previous ? previous.nextSibling : rows.firstChild
    while (place && (place as HTMLElement).inert) place = place.nextSibling
    if (place !== item.li) rows.insertBefore(item.li, place)
    previous = item.li
    if (added && !first) enter(item.li)
  }
  if (list.rows.length) empty.hidden = true
  else if (!rows.childElementCount) empty.hidden = false
  clear.hidden = !list.clearable

  keep(focused, held, order)
  measure()
}

// The keyboard never falls out of the list, and never onto a button that was
// not there when it was pressed: that could open a file unasked.
function keep(focused: HTMLElement | null, held: HTMLElement | null, order: HTMLElement[]): void {
  if (!focused || focused === document.body) return
  const there = focused.isConnected && !focused.hidden && !focused.closest('[inert]')
  if (there) {
    if (document.activeElement !== focused) focused.focus()
    return
  }
  if (!held) return close.focus()
  if (!held.inert) return held.focus()
  const at = order.indexOf(held)
  const next = [...order.slice(at + 1), ...order.slice(0, at).reverse()].find((li) => li.isConnected && !li.inert)
  ;(next ?? close).focus()
}

// The height the page wants, its margin included, as it will be once the rows
// have come or gone: the view grows at once and shrinks afterwards.
let told = 0
let shrinking: ReturnType<typeof setTimeout> | undefined
function wanted(): number {
  const staying = [...items.values()]
  const body = staying.length
    ? staying.reduce((sum, item) => sum + item.inner.offsetHeight, staying.length - 1)
    : // The words' own height, also while the last row is still leaving.
      emptyHeight()
  return Math.ceil(18 + 2 + header.offsetHeight + body)
}
function emptyHeight(): number {
  const hidden = empty.hidden
  empty.hidden = false
  const height = empty.offsetHeight
  empty.hidden = hidden
  return height
}
function send(height: number): void {
  told = height
  void petalbookDownloads.height(height)
}
function measure(): void {
  if (!card.classList.contains('ready')) return
  const height = wanted()
  if (height > told || reduced.matches) {
    clearTimeout(shrinking)
    shrinking = undefined
    if (height !== told) send(height)
  } else if (height < told) {
    // Not put off again by each frame of a row that is coming or going.
    shrinking ??= setTimeout(() => {
      shrinking = undefined
      const now = wanted()
      if (now !== told) send(now)
    }, 200)
  }
}

let latest: List | null = null
let ready = false
petalbookDownloads.onChanged((list) => {
  latest = list
  if (ready) render(list, false)
})

void petalbookDownloads.info().then(({ words, list }) => {
  document.documentElement.lang = words.lang
  write(element('title'), words.title)
  write(empty, words.empty)
  write(clear, words.clear)
  close.title = words.close
  close.setAttribute('aria-label', words.close)
  close.append(icon('close'))
  // What came while the words were on their way is the newer.
  render(latest ?? list, true)
  ready = true
  card.classList.add('ready')
  measure()
  card.animate([{ opacity: 0, transform: 'scale(0.95)' }, { opacity: 1, transform: 'none' }], { duration: time(150), easing: 'cubic-bezier(.22,1,.36,1)' })
  // A narrower window wraps the lines differently.
  new ResizeObserver(measure).observe(rows)
  addEventListener('resize', measure)
})

clear.addEventListener('click', () => void petalbookDownloads.clear())
close.addEventListener('click', () => void petalbookDownloads.close())
// Around the card the page below is seen, so a press there is one beside the list.
document.addEventListener('mousedown', ({ target }) => {
  if (target === document.documentElement || target === document.body) void petalbookDownloads.close()
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.repeat) void petalbookDownloads.close()
})

petalbookDownloads.onClosing(() => {
  let done = false
  const closed = () => {
    if (done) return
    done = true
    void petalbookDownloads.closed()
  }
  card.inert = true
  if (reduced.matches) return closed()
  const away = card.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(0.95)' }], {
    duration: 150,
    easing: 'ease-out',
    fill: 'forwards',
  })
  void away.finished.then(closed)
  // A view that is not drawn may never finish an animation.
  setTimeout(closed, 300)
})

export {}
