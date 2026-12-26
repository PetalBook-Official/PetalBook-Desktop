declare const petalbookFind: {
  info(): Promise<Record<'placeholder' | 'previous' | 'next' | 'close', string>>
  search(text: string): Promise<void>
  next(text: string): Promise<void>
  previous(text: string): Promise<void>
  close(): Promise<void>
  gone(): Promise<void>
  onLeave(handler: () => void): void
  onFound(handler: (active: number, total: number) => void): void
}

const element = (id: string) => document.getElementById(id) as HTMLElement
const input = element('text') as HTMLInputElement

petalbookFind.onLeave(() => {
  const bar = element('bar')
  bar.inert = true
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return void petalbookFind.gone()
  // From where it stands, also on its way in.
  const away = bar.animate([{ opacity: 0, translate: '0 -8px' }], { duration: 150, easing: 'ease-out', fill: 'forwards' })
  void away.finished.then(() => petalbookFind.gone())
})

void petalbookFind.info().then((s) => {
  input.placeholder = s.placeholder
  for (const id of ['previous', 'next', 'close'] as const) {
    element(id).title = s[id]
    element(id).setAttribute('aria-label', s[id])
  }
})
petalbookFind.onFound((active, total) => (element('count').textContent = input.value ? `${active}/${total}` : ''))
input.addEventListener('input', () => {
  if (!input.value) element('count').textContent = ''
  void petalbookFind.search(input.value)
})
input.addEventListener('keydown', (event) => {
  if (event.isComposing) return
  if (event.key === 'Escape') void petalbookFind.close()
  if (event.key === 'Enter') void (event.shiftKey ? petalbookFind.previous(input.value) : petalbookFind.next(input.value))
})
element('previous').addEventListener('click', () => void petalbookFind.previous(input.value))
element('next').addEventListener('click', () => void petalbookFind.next(input.value))
element('close').addEventListener('click', () => void petalbookFind.close())

// After a press the field keeps its border and has no ring, as in Core
// (lib/focusRing).
const root = document.documentElement
addEventListener('pointerdown', () => root.setAttribute('data-pointed', ''), true)
addEventListener('keydown', (event) => event.key === 'Tab' && root.removeAttribute('data-pointed'), true)

export {}
