// What this device keeps of the account belongs to the server it is on. A candidate and
// the release after it are one app with one folder, and may be made for two servers: a
// name for each keeps the sign-in, the cookies (which know no port) and the texts of the
// one from the other. Nothing of the other is touched, and it is there again with a
// version for it. (The engine does the same with the kept spaces.)
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export interface OfServer {
  // Of the server, without its address.
  id: string
  // Of Electron's session.
  partition: string
  // The files of the sign-in, and of those that are still to be ended.
  credential: string
  endings: string
}

export function ofServer(root: string, origin: string): OfServer {
  const id = createHash('sha256').update(origin).digest('hex').slice(0, 16)
  return {
    id,
    partition: `persist:account-${id}`,
    credential: join(root, `account-${id}.json`),
    // With the profile, which has the cookies.
    endings: join(root, 'chromium', `signed-out-${id}.json`),
  }
}
