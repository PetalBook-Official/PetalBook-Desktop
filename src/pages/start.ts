declare const petalbookStart: {
  info(): Promise<
    Record<'lang' | 'line' | 'title' | 'body' | 'restart' | 'copy' | 'copied' | 'quit', string> & {
      mode: 'starting' | 'failed'
      again: boolean
      strip: number
    }
  >
  restart(): Promise<void>
  copy(): Promise<void>
  quit(): Promise<void>
  gone(): Promise<void>
  onLeave(handler: () => void): void
}

const element = (id: string) => document.getElementById(id) as HTMLButtonElement

// A start quicker than this shows the mark alone, so that nothing flickers.
const slowAfter = 1_000

const main = document.querySelector('main')!
let slowTimer: ReturnType<typeof setTimeout> | undefined

petalbookStart.onLeave(() => {
  // Nothing more appears on a screen that is leaving.
  clearTimeout(slowTimer)
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return void petalbookStart.gone()
  main.addEventListener('transitionend', () => void petalbookStart.gone(), { once: true })
  main.classList.add('leave')
})

void petalbookStart.info().then((s) => {
  document.documentElement.lang = s.lang
  element('drag').style.height = `${s.strip}px`
  if (s.mode === 'starting') {
    slowTimer = setTimeout(
      () => {
        element('slow').hidden = false
        // Filled in once it is there, so that a screen reader says it.
        element('line').textContent = s.line
      },
      s.again ? 0 : slowAfter,
    )
    return
  }
  for (const id of ['title', 'body', 'restart', 'copy', 'quit'] as const) element(id).textContent = s[id]
  element('restart').addEventListener('click', () => {
    element('restart').disabled = true
    void petalbookStart.restart()
  })
  element('copy').addEventListener('click', () => {
    // The shorter answer must not move the other buttons under the pointer.
    element('copy').style.minWidth = `${element('copy').getBoundingClientRect().width}px`
    void petalbookStart.copy().then(() => (element('copy').textContent = s.copied))
  })
  element('quit').addEventListener('click', () => void petalbookStart.quit())
  element('mark').hidden = true
  element('failed').hidden = false
  // So that neither space nor Enter presses a button.
  element('title').focus()
})

export {}
