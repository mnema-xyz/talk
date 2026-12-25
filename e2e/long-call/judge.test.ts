import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Look } from './page.ts'
import { callsThatEnded, causeOf, connections, judge, onSlots, runsOf, wanted, type Happening, type Reading, type Run } from './judge.ts'

const T0 = 1_000_000
const [A, B] = [{ name: 'm1', id: 'a', browser: 'chromium' }, { name: 'm2', id: 'b', browser: 'chromium' }]

/** m1's page over `seconds`: hears m2 and sees m2's camera, but not in the seconds named. */
function page(seconds: number, silent: (s: number) => boolean, frozen: (s: number) => boolean = () => false): Reading[] {
  const readings: Reading[] = []
  let energy = 0
  let picture = 0
  for (let i = 0; i <= seconds * 2; i++) {
    if (!silent(i / 2)) energy += 0.01
    if (!frozen(i / 2)) picture++
    readings.push({ t: T0 + i * 500, load: 1, me: 'a', sock: true, talk: 't', conn: ['connected'], made: 1, blocked: false, muted: false, cam: false, share: false, epoch: 1, code: '', holders: 2, listed: [], cams: ['b'], screens: [],
      seen: ['b'], capped: [], unreadable: [], lines: { b: [{ k: '1', e: energy, s: i * 24_000, pl: i * 24_000, pk: i * 25 }] }, mic: 1, tiles: { b: { w: 640, l: 90, v: 30, h: picture, f: picture } }, stage: null, still: [], players: 1, toasts: [] } satisfies Look)
  }
  return readings
}
const happening = (id: number, who: string, what: string, from: number, to = from): Happening => ({ id, who, what, from: T0 + from * 1000, to: T0 + to * 1000 })
const call = (readings: Reading[], seconds: number, ...more: Happening[]): Run => ({ people: [A, B] as Run['people'], roles: {}, readings: new Map([['m1', readings], ['m2', []]]), from: T0, to: T0 + seconds * 1000,
  happenings: [happening(1, 'm1', 'join', -10), happening(2, 'm2', 'join', -8), ...more] })
const sound = (run: Run) => judge(run).gaps.filter(gap => gap.kind === 'sound' && gap.viewer === 'm1')

test('a call without a gap has none', () => {
  assert.deepEqual(sound(call(page(60, () => false), 60)), [])
})
test('a silence is found with its length and with what happened to one of the two', () => {
  const [gap, ...more] = sound(call(page(60, s => s > 20 && s <= 28), 60, happening(3, 'm2', 'drop 5 s silent', 20, 25)))
  assert.equal(more.length, 0)
  assert.equal(gap?.seconds, 8)
  assert.equal(gap?.near, 'own')
  assert.equal(gap?.after, 3)
})
test('a silence of two members who did nothing is told apart', () => {
  assert.equal(sound(call(page(60, s => s > 20 && s <= 28), 60, happening(3, 'm5', 'reload', 20, 22)))[0]?.near, 'bystander')
  assert.equal(sound(call(page(60, s => s > 20 && s <= 28), 60))[0]?.near, 'none')
})
test('who is muted is not missed, and being heard all the same is reported', () => {
  const mute = [happening(3, 'm2', 'mute', 20), happening(4, 'm2', 'unmute', 30)]
  assert.deepEqual(sound(call(page(60, s => s > 20 && s <= 30), 60, ...mute)), [])
  assert.equal(judge(call(page(60, () => false), 60, ...mute)).forbidden.length, 1)
})
test('a picture that stands still counts as lost, a short stutter does not', () => {
  const camera = happening(3, 'm2', 'camera on', 1)
  const gaps = (from: number, to: number) => judge(call(page(60, () => false, s => s > from && s <= to), 60, camera)).gaps.filter(gap => gap.kind === 'camera')
  assert.equal(gaps(10, 20)[0]?.how, 'frozen')
  assert.deepEqual(gaps(10, 11), [])
})
test('time nobody read is neither heard nor silent', () => {
  const readings = page(60, () => false).filter(({ t }) => t < T0 + 20_000 || t > T0 + 30_000)
  const slots = onSlots(readings, T0, 120, () => 1)
  assert.equal(slots.filter(slot => slot === null).length, 22)
  assert.deepEqual(sound(call(readings, 60)), [])
})
test('one good moment does not split a silence in two', () => {
  assert.deepEqual(runsOf([1, 0, 0, 1, 0, 0, 1], Array<boolean>(7).fill(true), 2), [{ from: 1, to: 5 }])
})
test('wanted follows the orders on and off', () => {
  const slots = wanted([happening(1, 'm1', 'camera on', 1), happening(2, 'm1', 'camera off', 3)], 'm1', /^camera on$/, /^camera off$/, T0, 10)
  assert.deepEqual(slots.map(Number), [0, 0, 1, 1, 1, 1, 0, 0, 0, 0])
})
test('an event explains only what begins with it', () => {
  assert.equal(causeOf({ from: T0 + 40_000, to: T0 + 45_000 }, ['m1'], [happening(1, 'm1', 'reload', 20, 25)]).near, 'none')
})
test('a tile that is not on screen is not missed', () => {
  const readings = page(60, () => false, () => true).map(reading => ('nothing' in reading ? reading : { ...reading, seen: [] }))
  assert.deepEqual(judge(call(readings, 60, happening(3, 'm2', 'camera on', 1))).gaps.filter(gap => gap.kind === 'camera'), [])
})
test('packets that make no sample on a connected line are a dead connection', () => {
  const alive = page(60, () => false)
  const dead = alive.map(reading => ('nothing' in reading ? reading : { ...reading, lines: { b: [{ ...reading.lines['b']?.[0] as NonNullable<Look['lines'][string]>[number], pl: 0, s: 0 }] } }))
  assert.deepEqual(connections(call(alive, 60)).map(one => one.dead), [[]])
  assert.deepEqual(connections(call(dead, 60)).map(one => one.dead), [['m2']])
})
test('a call of two that a restart ended counts as told only when the page left it and said so', () => {
  const restart = happening(3, '', 'restart', 20, 23)
  const pageThat = (leaves: boolean, says: string[]) => page(60, () => false).map(reading => ('nothing' in reading || reading.t < T0 + 25_000 ? reading : { ...reading, talk: leaves ? null : 't', toasts: says }))
  assert.equal(callsThatEnded(call(pageThat(true, ['This Talk has ended.']), 60, restart)).told, 1)
  assert.equal(callsThatEnded(call(pageThat(true, []), 60, restart)).told, 0)
  const stuck = callsThatEnded(call(pageThat(false, []), 60, restart))
  assert.deepEqual([stuck.told, stuck.of], [0, 1])
})
test('the first sound after the unmute is not held against the mute, a sound in the middle of it is', () => {
  const mute = [happening(3, 'm2', 'mute', 20), happening(4, 'm2', 'unmute', 30)]
  assert.deepEqual(judge(call(page(60, s => s > 20 && s <= 29.5), 60, ...mute)).forbidden, [])
  assert.equal(judge(call(page(60, s => (s > 20 && s <= 25) || (s > 25.5 && s <= 30)), 60, ...mute)).forbidden.length, 1)
})
