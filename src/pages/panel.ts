// What the start screen and the card of a stop say when something is wrong: a
// title, one sentence, and Quit, Copy Report and Restart.
export type PanelWords = Record<'title' | 'body' | 'restart' | 'copy' | 'copied' | 'quit', string>

export const element = (id: string) => document.getElementById(id) as HTMLButtonElement

export function fill(words: PanelWords): void {
  for (const id of ['title', 'body', 'restart', 'copy', 'quit'] as const) element(id).textContent = words[id]
}

export function wire(calls: Record<'restart' | 'copy' | 'quit', () => Promise<void>>, words: () => PanelWords): void {
  element('restart').addEventListener('click', () => {
    element('restart').disabled = true
    void calls.restart()
  })
  element('copy').addEventListener('click', () => {
    // The shorter answer must not move the other buttons under the pointer.
    element('copy').style.minWidth = `${element('copy').getBoundingClientRect().width}px`
    void calls.copy().then(() => (element('copy').textContent = words().copied))
  })
  element('quit').addEventListener('click', () => void calls.quit())
}
