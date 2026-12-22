declare const petalbookCrash: {
  info(): Promise<Record<'lang' | 'title' | 'body' | 'restart' | 'restarting' | 'copy' | 'copied' | 'quit', string>>
  restart(): Promise<void>
  copy(): Promise<void>
  quit(): Promise<void>
}

const element = (id: string) => document.getElementById(id) as HTMLButtonElement

void petalbookCrash.info().then((s) => {
  document.documentElement.lang = s.lang
  for (const id of ['title', 'body', 'restart', 'copy', 'quit'] as const) {
    element(id).textContent = s[id]
    element(id).hidden = s[id] === ''
  }
  element('restart').addEventListener('click', () => {
    element('restart').disabled = true
    element('restart').textContent = s.restarting
    void petalbookCrash.restart()
  })
  element('copy').addEventListener('click', () => {
    void petalbookCrash.copy().then(() => (element('copy').textContent = s.copied))
  })
  element('quit').addEventListener('click', () => void petalbookCrash.quit())
})

export {}
