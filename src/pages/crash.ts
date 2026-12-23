import { element, fill, type PanelWords, wire } from './panel.ts'

declare const petalbookCrash: {
  info(): Promise<PanelWords & { lang: string; strip: number; busy: boolean; restarting: string }>
  restart(): Promise<void>
  copy(): Promise<void>
  quit(): Promise<void>
  gone(): Promise<void>
  onChanged(handler: () => void): void
  onLeave(handler: () => void): void
}

const card = document.querySelector('main')!
let said: PanelWords

async function show(): Promise<void> {
  const s = await petalbookCrash.info()
  said = s
  document.documentElement.lang = s.lang
  element('drag').style.height = `${s.strip}px`
  fill(s)
  element('restart').disabled = s.busy
  if (s.busy) element('restart').textContent = s.restarting
  card.hidden = false
  // So that neither space nor Enter presses a button.
  if (!s.busy) element('title').focus()
}

wire(petalbookCrash, () => said)
petalbookCrash.onChanged(() => void show())
petalbookCrash.onLeave(() => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return void petalbookCrash.gone()
  card.addEventListener('animationend', () => void petalbookCrash.gone(), { once: true })
  document.body.classList.add('leave')
})
void show()
