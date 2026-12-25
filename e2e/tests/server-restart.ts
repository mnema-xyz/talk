import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Restarts the server under the open pages, as every update does. It stays away for `seconds` (e2e/run.sh). */
export function restartServer(seconds: number) {
  const dir = process.env.E2E_SERVER_DIR
  if (!dir) throw new Error('E2E_SERVER_DIR is required (run via e2e/run.sh)')
  writeFileSync(join(dir, 'restart'), String(seconds))
  process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 'SIGTERM')
}
