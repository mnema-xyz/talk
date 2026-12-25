// The messages between the server and a Talk's media group are written down as files by the Go tests
// (internal/ws/groupline/examples_test.go, doc/talk-lead.md). The web app reads the same files: it must find every
// message, and come to the same hashes with the crypto of the browser.
import { webcrypto } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { nameOf, packageIdOf, proofOf } from './groupNames'
import { fromBase64 } from './lineMessages'

const dir = join(import.meta.dirname, '..', '..', '..', '..', 'internal/ws/groupline/testdata')
const read = <T>(file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as T

interface Claim { run: string; number: number; proof: string }
interface Names { epoch_authenticator: string; state: Claim; name: string; package: string; package_id: string }
interface Step { page?: string; type?: string; out: { to: string[]; type: string; body: { number?: number } }[] }

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

describe('the example messages of the media group', () => {
  const messages = readdirSync(join(dir, 'messages'))

  it.each(messages)('%s names its own type and is for one Talk', (file) => {
    const { type, payload } = read<{ type: string; payload: { channel_id: string; body?: object; group?: object } }>(`messages/${file}`)
    expect(file).toMatch(new RegExp(`^(page|server)-${type}\\.json$`))
    expect(payload.channel_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(payload.body ?? payload.group).toBeTypeOf('object')
  })

  it.each(readdirSync(join(dir, 'stories')))('every message of the story %s has an example', (file) => {
    for (const { type, out } of read<{ steps: Step[] }>(`stories/${file}`).steps) {
      if (type) expect(messages).toContain(`page-${type}.json`)
      for (const told of out) expect(messages).toContain(`server-${told.type}.json`)
    }
  })

  it('refuses a commit in a few words: which one, why, and where the group stands', () => {
    const { payload } = read<{ payload: { body: object } }>('messages/server-media_refused.json')
    expect(Object.keys(payload.body).sort()).toEqual(['lead', 'next', 'number', 'reason'])
  })

  it('give a state and a package the names the web app gives them', async () => {
    const { epoch_authenticator, state, name, package: pack, package_id } = read<Names>('names.json')
    expect(await proofOf(fromBase64(epoch_authenticator) as Uint8Array)).toBe(state.proof)
    expect(await nameOf(state)).toBe(name)
    expect(await packageIdOf(fromBase64(pack) as Uint8Array)).toBe(package_id)
  })
})
