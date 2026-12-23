declare const petalbookCrash: {
  info(): Promise<Record<'lang' | 'title' | 'body' | 'restart' | 'restarting' | 'copy' | 'copied' | 'quit', string>>
  restart(): Promise<void>
  copy(): Promise<void>
  quit(): Promise<void>
  height(px: number): Promise<void>
}

const element = (id: string) => document.getElementById(id) as HTMLButtonElement

void petalbookCrash.info().then((s) => {
  document.documentElement.lang = s.lang
  for (const id of ['title', 'body', 'restart', 'copy', 'quit'] as const) element(id).textContent = s[id]
  element('restart').addEventListener('click', () => {
    element('restart').disabled = true
    element('restart').textContent = s.restarting
    void petalbookCrash.restart()
  })
  element('copy').addEventListener('click', () => {
    // The shorter answer must not move the other buttons under the pointer.
    element('copy').style.minWidth = `${element('copy').getBoundingClientRect().width}px`
    void petalbookCrash.copy().then(() => (element('copy').textContent = s.copied))
  })
  element('quit').addEventListener('click', () => void petalbookCrash.quit())
  const main = document.querySelector('main')!
  main.hidden = false
  // The window is as high as its text. Told at once, as a window not shown yet
  // may draw no frame.
  void petalbookCrash.height(main.offsetHeight)
  new ResizeObserver(() => void petalbookCrash.height(main.offsetHeight)).observe(main)
  // So that neither space nor Enter presses a button.
  element('title').focus()
})

export {}
