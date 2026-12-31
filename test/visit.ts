// A page that a person opens, as a browser asks for it. (fetch says that it is a
// script's.) It goes nowhere by itself.
import { get } from 'node:http'

export interface Visit {
  status: number
  location: string | undefined
  text: string
}

export const visit = (url: string) =>
  new Promise<Visit>((resolve, reject) => {
    const headers = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
    get(url, { agent: false, headers }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (part: string) => (text += part))
      res.on('end', () => resolve({ status: res.statusCode!, location: res.headers.location, text }))
    }).on('error', reject)
  })
