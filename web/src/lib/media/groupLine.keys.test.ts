import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mediaGroupId, ROTATE_JITTER_MS, ROTATE_MS } from './bounds'
import type { Held } from './groupFollow'
import { epochMaterial, stateSecrets } from './groupKeys'
import { credentialOf, RawMember } from './groupRaw.fixture'
import { anna, ben, cleo, dora, group, OTHER_RUN, said, Talk } from './groupTalk.fixture'
import { suite, type OwnPackage } from './groupTree'
import { fixtureId } from '../../test-fixtures.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const inside = (talk: Talk) => talk.line as unknown as { held: Held | null, pack: { own: OwnPackage } | null }
const left = (secrets: Uint8Array[]) => secrets.filter(secret => secret.some(byte => byte !== 0))

describe('the secrets of a state are gone after', () => {
  it.each<[string, (talk: Talk) => Promise<unknown>]>([
    ['a commit it followed', talk => talk.commits({})],
    ['a commit it could not read', talk => talk.commits({}, { commit: 'AAAA' })],
    ['a commit that leads to another state', talk => talk.commits({}, { name: 'AAAA' })],
    ['a commit that is not what it says', talk => talk.commits({}, { removes: [cleo] })],
    ['its removal', talk => talk.commits({ removes: [ben] })],
    ['a commit it missed', talk => talk.says('media_lead', { number: 9, lead: anna })],
    ['the end of the group', talk => talk.says('media_lead', { number: 0, lead: anna })],
    ['an old key at its own seat', talk => talk.says('media_seat', { user_id: ben, status: 'here', old_key: true, ...talk.place })],
    ['a restart of the server', async (talk) => {
      await talk.line.lost()
      talk.run = OTHER_RUN
      await talk.rename()
      await talk.enters()
    }],
    ['the end of the call', talk => talk.line.close()],
  ])('%s', async (_, leave) => {
    const talk = await Talk.together(cleo)
    const secrets = stateSecrets(inside(talk).held?.state as Held['state'])
    expect(left(secrets).length).toBeGreaterThan(8)
    await leave(talk)
    const now = inside(talk).held
    const inUse = new Set(now ? stateSecrets(now.state) : [])
    expect(left(secrets.filter(secret => !inUse.has(secret)))).toEqual([])
    // What the next state goes on using is still there.
    if (now) expect(left([now.state.keySchedule.exporterSecret, now.state.signaturePrivateKey])).toHaveLength(2)
  })
})

describe('the private key of a renewal I proposed', () => {
  async function proposes() {
    const talk = await Talk.together(cleo)
    vi.spyOn(talk.line.clock, 'ownKeyAge').mockReturnValue(ROTATE_MS + ROTATE_JITTER_MS)
    expect(said(await talk.line.act())).toEqual(['media_propose'])
    vi.restoreAllMocks()
    const { renewal } = (talk.line as unknown as { leading: { renewal: { key: Uint8Array, text: string } } }).leading
    return { talk, key: renewal.key, text: renewal.text }
  }

  it.each<[string, (talk: Talk) => Promise<unknown>]>([
    ['the state ended without it, also when I lead by then', (talk) => { talk.leader = ben; return talk.commits({}) }],
    ['I could not follow the commit that was to use it', talk => talk.commits({}, { renews: [ben] })],
    ['the call is over', talk => talk.line.close()],
  ])('is gone when %s', async (_, ends) => {
    const { talk, key } = await proposes()
    await talk.line.lost()
    expect(left([key])).toHaveLength(1) // a commit on its way may still use it
    await talk.enters()
    await ends(talk)
    expect(left([key])).toEqual([])
  })

  it('is in use when a commit took the renewal up', async () => {
    const { talk, key, text } = await proposes()
    await talk.lead.take(text)
    await talk.commits({}, { renews: [ben] })
    expect(stateSecrets(inside(talk).held?.state as Held['state'])).toContain(key)
    expect(left([key])).toHaveLength(1)
  })
})

it('the secrets of a package are gone when it is replaced, and the one for its welcome when it was used', async () => {
  const talk = await Talk.open()
  await talk.line.enter()
  const replaced = inside(talk).pack?.own as OwnPackage
  const { enter } = await talk.enters()
  expect(left(Object.values(replaced.privatePackage))).toEqual([])
  const used = inside(talk).pack?.own as OwnPackage
  await talk.commits({ adds: [{ id: ben, package: enter.package }] })
  expect(left([used.privatePackage.initPrivateKey])).toEqual([])
  expect(left([used.privatePackage.signaturePrivateKey])).toHaveLength(1)
})

describe('there are no keys', () => {
  it('for a group in which I am not, for another group, or when one member has two leaves', async () => {
    const lead = await RawMember.open(anna, group)
    await lead.found()
    const [first, second] = await Promise.all([cleo, dora].map(id => RawMember.open(id, group)))
    const made = await lead.commit({ adds: [first, second].map(member => ({ id: member?.id as string, package: member?.package as string })) })
    const cs = await suite()
    expect(await epochMaterial(lead.state, group, anna, cs)).not.toBeNull()
    expect(await epochMaterial(lead.state, group, ben, cs)).toBeNull()
    expect(await epochMaterial(lead.state, mediaGroupId(fixtureId(8)) as Uint8Array, anna, cs)).toBeNull()
    // Cleo renews her key and calls herself Dora with it.
    await first?.join(made.welcome as string)
    await lead.take(await first?.propose({ credential: credentialOf(dora) }) as string)
    await lead.commit()
    expect(await epochMaterial(lead.state, group, anna, cs)).toBeNull()
  })
})

describe('what it does not hear any more', () => {
  it('who left while I was away is missing when I am back', async () => {
    const talk = await Talk.together(cleo)
    await talk.line.lost()
    talk.seats = talk.seats.filter(seat => seat.user_id !== cleo)
    await talk.enters()
    for (let i = 0; i < 16; i++) {
      talk.now += 5000
      talk.line.clock.answered(talk.now)
    }
    expect(talk.line.clock.stop()).toBe('missing')
  })

  it('a member that missed a commit stops after 20 seconds, although the server answers', async () => {
    const talk = await Talk.together()
    expect(said(await talk.says('media_lead', { number: 9, lead: anna }))).toEqual(['media_offer'])
    for (let i = 0; i < 4; i++) {
      expect(talk.line.clock.stop()).toBeNull()
      talk.now += 5000
      talk.line.clock.answered(talk.now)
    }
    expect(talk.line.clock.stop()).toBe('apart')
  })
})
