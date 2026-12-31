import { element, fill, type PanelWords, wire } from './panel.ts'

declare const petalbookStart: {
  info(): Promise<
    PanelWords & {
      lang: string
      line: string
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

// A start quicker than this shows the mark alone, so that nothing flickers.
const slowAfter = 1_000

const main = document.querySelector('main')!
let slowTimer: ReturnType<typeof setTimeout> | undefined

// Restart loads this page anew. The page that was pressed leaves word, so that
// the mark fades in from its first frame: asked of the shell, the answer could
// come after the mark had been seen.
if (sessionStorage.getItem('again')) {
  sessionStorage.removeItem('again')
  element('mark').classList.add('arrive')
}
element('restart').addEventListener('click', () => sessionStorage.setItem('again', '1'))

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
  fill(s)
  wire(petalbookStart, () => s)
  element('mark').hidden = true
  element('failed').hidden = false
  // So that neither space nor Enter presses a button.
  element('title').focus()
})
