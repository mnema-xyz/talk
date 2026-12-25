import { describe, expect, it } from 'vitest'
import { ABSENT_MS, HEARTBEAT_MS } from './bounds'
import type { Leaf } from './groupTree'
import { AWAY_MS, MISSING_MS, OTHER_KEY_MS, OwnClock, OWN_KEY_MS, REMOVE_KEY_MS, SILENT_MS, WORD_MS } from './ownClock'
import { LEASE_MS, PERMIT_EVERY_MS } from './sendPermit'

const SECOND = 1000
const MINUTE = 60 * SECOND

/** The clock of Anna, who shares a group with the members named. `ben:2` is Ben's leaf after one renewal, `ben#2` a leaf of a new tab. */
function anna(...others: string[]) {
  const at = { now: 5000, wall: 1_000_000 }
  const own = new OwnClock('anna', { now: () => at.now, wall: () => at.wall })
  const leaves = (names: string[]) => new Map(names.map((name): [string, Leaf] => {
    const [signer = '', key = '1'] = name.split(':')
    return [signer.split('#')[0] ?? '', { signer, key }]
  }))
  let epoch = 7
  const a = {
    own,
    wait(ms: number) { at.now += ms; at.wall += ms },
    /** The page runs, and nobody tells it anything. */
    runs(ms: number) {
      for (let left = ms; left > 0; left -= 2 * SECOND) {
        a.wait(Math.min(left, 2 * SECOND))
        own.sendFor()
      }
    },
    /** The machine sleeps: only the wall clock goes on. */
    sleep(ms: number) { at.wall += ms },
    now: () => at.now,
    enter(...names: string[]) { own.enter(epoch = 7, leaves(['anna', ...names])) },
    follow(...names: string[]) { own.follow(++epoch, leaves(names)) },
    beat(id: string, signer = id, inEpoch = epoch, sentAt = at.now) { own.heard(id, signer, inEpoch, sentAt) },
    /** Lets time pass with a server that answers, everybody's heartbeats and renewals, except those of `silent`. */
    live(ms: number, silent: string[] = []) {
      for (let left = ms; left > 0; left -= 5 * SECOND) {
        a.wait(Math.min(left, 5 * SECOND))
        own.answered(at.now)
        for (const id of others) if (!silent.includes(id)) a.beat(id)
      }
    },
  }
  own.room(['anna', ...others], at.now, false)
  a.enter(...others)
  return a
}

/** Anna saw the others come in, so she knows how old their keys are. */
function annaBefore(...others: string[]) {
  const a = anna(...others)
  a.enter()
  a.follow('anna', ...others)
  return a
}

describe('a member of my tree that is not connected (rule 8)', () => {
  it('stops my sending after 80 seconds', () => {
    const a = anna('ben', 'cleo')
    a.own.seat('ben', false)
    a.live(MISSING_MS - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
    expect(a.own.sendFor()).toBe(0)
  })

  it('is counted in total: coming back for a moment does not help', () => {
    const a = anna('ben')
    for (let i = 0; i < 2; i++) {
      a.own.seat('ben', false)
      a.live(39 * SECOND)
      a.own.seat('ben', true)
      a.live(MINUTE)
    }
    expect(a.own.stop()).toBeNull()
    a.own.seat('ben', false)
    a.live(2 * SECOND)
    expect(a.own.stop()).toBe('missing')
    a.own.seat('ben', true)
    expect(a.own.stop()).toBe('missing')
  })

  it('no longer counts once it is out of my tree, and its new tab starts from nothing', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.live(79 * SECOND)
    a.own.seat('ben', true)
    a.follow('anna:2', 'ben#2')
    a.own.seat('ben', false)
    a.live(79 * SECOND)
    expect(a.own.stop()).toBeNull()
    a.follow('anna:3')
    a.live(MINUTE)
    expect(a.own.stop()).toBeNull()
  })

  it('counts from my entry when the server never listed it', () => {
    const a = anna('ben')
    a.enter('ben', 'mallory')
    a.live(MISSING_MS)
    expect(a.own.stop()).toBe('missing')
  })

  it('takes its time along when I am let in again', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.live(50 * SECOND)
    a.own.drop()
    a.live(MINUTE)
    a.enter('ben')
    a.live(29 * SECOND)
    expect(a.own.stop()).toBeNull()
    a.live(SECOND)
    expect(a.own.stop()).toBe('missing')
  })

  it('runs on while I do not hear the server and still send', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.live(70 * SECOND)
    a.own.lost()
    a.wait(10 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
  })

  it('runs from the server’s last word when somebody left while I was away, and not at all when it is still there', () => {
    const a = anna('ben', 'cleo')
    a.wait(4 * SECOND)
    a.own.lost()
    a.wait(5 * SECOND)
    a.own.room(['anna', 'cleo'], a.now(), true)
    a.live(71 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
    a.follow('anna:2', 'cleo')
    a.own.answered(a.now())
    expect(a.own.stop()).toBeNull()
  })

  it('is not reset by a message that comes after the connection is gone', () => {
    const a = anna('ben')
    a.own.lost()
    a.own.seat('ben', false)
    a.wait(10 * SECOND)
    a.own.room(['anna'], a.now(), true)
    a.live(70 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
  })

  it('does not run in the time in which I did not send', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.live(30 * SECOND)
    a.own.lost()
    a.runs(5 * MINUTE)
    a.own.room(['anna'], a.now(), true)
    a.enter('ben')
    // 30 seconds, and 20 without the server's word.
    a.live(30 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
  })
})

describe('a page that stood still while its connection lived on', () => {
  it('counts nobody as missing for longer than it went on sending: 10 seconds', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.wait(10 * MINUTE)
    // Ben was back long ago, but I hear that only now.
    a.own.seat('ben', true)
    a.own.answered(a.now())
    expect(a.own.stop()).toBeNull()
    a.own.seat('ben', false)
    a.live(70 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
  })

  it('counts all the time in which it did run, also between two such times', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.live(35 * SECOND)
    a.wait(MINUTE)
    a.own.sendFor()
    a.live(35 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
  })

  it('counts no less than that when its connection was gone as well', () => {
    const a = anna('ben')
    a.own.answered(a.now())
    a.own.lost()
    a.runs(16 * SECOND)
    a.wait(MINUTE)
    a.own.room(['anna'], a.now(), false)
    a.enter('ben')
    // 20 seconds from the last answer.
    a.live(60 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('missing')
  })
})

describe('a member let in anew with its old signature key (rule 8)', () => {
  const tree = (key: string, fresh: boolean) => new Map<string, Leaf>([['anna', { signer: 'anna', key: '1' }], ['ben', { signer: 'ben', key, fresh }]])

  it('does not silence me, however often it is away and comes back so', () => {
    const a = anna('ben')
    for (let i = 0; i < 20; i++) {
      a.own.seat('ben', false)
      a.live(20 * SECOND)
      a.own.seat('ben', true)
      expect(a.own.stop()).toBeNull()
      a.own.enter(7, tree(`package ${i}`, true))
    }
  })

  it('starts the 80 seconds anew once for each time it was let in, not each time I am', () => {
    const a = anna('ben')
    a.own.letInAnew('ben')
    a.enter('ben')
    a.own.seat('ben', false)
    a.live(60 * SECOND)
    a.enter('ben')
    a.live(20 * SECOND)
    expect(a.own.stop()).toBe('missing')
  })

  it('starts neither the silence nor the age of its key anew', () => {
    const a = anna('ben')
    a.live(40 * MINUTE, ['ben'])
    a.follow('anna:2')
    a.enter('ben')
    a.live(5 * MINUTE, ['ben'])
    expect(a.own.stop()).toBe('silent')
  })
})

describe('silence and old keys (rule 8)', () => {
  it('stops my sending 45 minutes after a listed member was there for certain', () => {
    const a = anna('ben', 'cleo')
    a.live(10 * MINUTE)
    a.follow('anna:2', 'ben', 'cleo')
    a.live(MINUTE)
    // Ben's last heartbeats belong to the state that began now.
    a.live(29 * MINUTE, ['ben'])
    a.follow('anna:3', 'ben', 'cleo')
    a.live(15 * MINUTE - 1, ['ben'])
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('silent')
  })

  it('gives no more than that when the server keeps back the commits and the heartbeats after them', () => {
    const a = anna('ben')
    a.beat('ben')
    const kept = [1, 2, 3, 4].map(minute => ({ epoch: 7 + minute, sentAt: a.now() + minute * MINUTE }))
    for (const [i, { epoch, sentAt }] of kept.entries()) {
      a.live(12 * MINUTE - 1, ['ben'])
      expect(a.own.stop()).toBeNull()
      a.follow(`anna:${i + 2}`, 'ben')
      a.beat('ben', 'ben', epoch, sentAt)
    }
    // 48 minutes have passed. The last one was sent in the 4th.
    expect(a.own.stop()).toBeNull()
    a.live(MINUTE + 4, ['ben'])
    expect(a.own.stop()).toBe('silent')
  })

  it('gives no more than that when the server hands a heartbeat over late', () => {
    const a = anna('ben')
    const sentAt = a.now()
    a.live(39 * MINUTE, ['ben'])
    a.beat('ben', 'ben', 7, sentAt)
    a.follow('anna:2', 'ben')
    a.live(6 * MINUTE - 1, ['ben'])
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('silent')
  })

  it('stops my sending when my own key was not renewed for 40 minutes, whatever else is committed', () => {
    const a = anna('ben')
    a.live(20 * MINUTE)
    a.follow('anna', 'ben:2')
    a.live(20 * MINUTE - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('own-key')
    a.follow('anna:2', 'ben:2')
    expect(a.own.stop()).toBeNull()
  })

  it('stops my sending when the key of another member was not renewed for 75 minutes', () => {
    const a = anna('ben', 'cleo')
    for (let i = 2; i < 4; i++) {
      a.live(30 * MINUTE)
      a.follow(`anna:${i}`, `ben:${i}`, 'cleo')
    }
    a.live(15 * MINUTE - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('old-key')
    expect(OTHER_KEY_MS).toBe(75 * MINUTE)
    a.follow('anna:4', 'ben:4', 'cleo:2')
    expect(a.own.stop()).toBeNull()
  })
})

describe('being let in again starts nothing anew (rule 8)', () => {
  it('neither the silence of a member', () => {
    const a = anna('ben')
    for (let i = 0; i < 4; i++) {
      a.live(11 * MINUTE, ['ben'])
      a.enter('ben')
    }
    a.live(MINUTE - 1, ['ben'])
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('silent')
  })

  it('nor the age of its key', () => {
    const a = anna('ben')
    a.live(39 * MINUTE)
    a.enter('ben')
    a.live(36 * MINUTE - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('old-key')
    a.enter('ben:2')
    expect(a.own.stop()).toBeNull()
  })

  it('and a sign of life that came while I did not send is not worth more than one that comes now', () => {
    const a = anna('ben')
    a.wait(30 * MINUTE)
    a.follow('anna:2', 'ben')
    a.beat('ben')
    a.wait(MINUTE)
    a.enter('ben:2')
    a.live(39 * MINUTE, ['ben'])
    a.follow('anna:3', 'ben:2')
    a.live(6 * MINUTE - 1, ['ben'])
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('silent')
  })

  it('but the time in which I did not send does not count as silence', () => {
    const a = anna('ben')
    a.live(20 * MINUTE, ['ben'])
    a.own.lost()
    a.wait(3 * 60 * MINUTE)
    a.own.room(['anna', 'ben'], a.now(), false)
    a.enter('ben:2')
    // 20 minutes, and 20 seconds without the server's word.
    a.live(25 * MINUTE - WORD_MS - 1, ['ben'])
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('silent')
  })

  it('nor does the time in which I held no state', () => {
    const a = anna('ben')
    a.live(20 * MINUTE, ['ben'])
    a.own.drop()
    a.live(60 * MINUTE)
    a.enter('ben:2')
    a.live(25 * MINUTE - 1, ['ben'])
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('silent')
  })
})

describe('my own connection (rule 8)', () => {
  it('may drop for a moment, and I go on sending', () => {
    const a = anna('ben')
    for (const gone of [1, 5, 8]) {
      a.live(MINUTE)
      a.own.lost()
      a.wait(gone * SECOND)
      expect(a.own.stop()).toBeNull()
      a.own.room(['anna', 'ben'], a.now(), true)
      expect(a.own.stop()).toBeNull()
    }
  })

  it('may be gone for 20 seconds after the last message the server answered, not longer', () => {
    const a = anna('ben')
    a.wait(4 * SECOND)
    a.own.lost()
    a.wait(16 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    expect(a.own.sendFor()).toBe(1)
    a.wait(1)
    expect(a.own.stop()).toBe('apart')
    expect(a.own.sendFor()).toBe(0)
  })

  it('lets me send in a state that is over until I have a new key, but no longer than without a connection', () => {
    const a = anna('ben')
    a.own.lost()
    a.wait(8 * SECOND)
    a.own.room(['anna', 'ben'], a.now(), false)
    a.live(12 * SECOND - 1)
    expect(a.own.stop()).toBeNull()
    expect(a.own.takeBeat()).toBe(false)
    a.wait(1)
    expect(a.own.stop()).toBe('apart')
    a.enter('ben')
    expect(a.own.stop()).toBeNull()
    expect(a.own.takeBeat()).toBe(true)
  })

  it('sends nothing without a state', () => {
    const a = anna('ben')
    a.own.drop()
    expect(a.own.stop()).toBe('apart')
    a.own.lost()
    expect(a.own.sendFor()).toBe(0)
  })

  it('needs a new key after 15 seconds away in total', () => {
    const a = anna('ben')
    a.own.lost()
    a.wait(8 * SECOND)
    a.own.room(['anna', 'ben'], a.now(), true)
    a.live(MINUTE)
    a.own.lost()
    a.wait(7 * SECOND)
    expect(a.own.needsNewKey()).toBe(false)
    a.wait(1)
    expect(a.own.needsNewKey()).toBe(true)
    a.own.room(['anna', 'ben'], a.now(), true)
    // The old key is good until the new one comes, as if I were still away.
    expect(a.own.stop()).toBeNull()
    a.live(13 * SECOND)
    expect(a.own.stop()).toBe('apart')
    a.enter('ben')
    expect(a.own.stop()).toBeNull()
    expect(a.own.needsNewKey()).toBe(false)
  })

  it('counts the time away from the last message the server answered', () => {
    const a = anna('ben')
    a.wait(12 * SECOND)
    a.own.lost()
    a.wait(3 * SECOND + 1)
    expect(a.own.needsNewKey()).toBe(true)
  })

  it('stops me when the server does not answer for 20 seconds, until it does', () => {
    const a = anna('ben')
    a.wait(WORD_MS - 1)
    expect(a.own.stop()).toBeNull()
    a.wait(1)
    expect(a.own.stop()).toBe('apart')
    a.own.answered(a.now())
    expect(a.own.stop()).toBeNull()
  })

  it('waits for a new answer after a sleep in which the monotonic clock stood still', () => {
    const a = anna('ben')
    const before = a.now()
    a.sleep(MINUTE)
    expect(a.own.stop()).toBe('apart')
    a.own.answered(before - 1)
    expect(a.own.stop()).toBe('apart')
    a.own.answered(a.now())
    expect(a.own.stop()).toBeNull()
  })

  it('counts a short sleep as time without an answer', () => {
    const a = anna('ben')
    a.sleep(12 * SECOND)
    expect(a.own.sendFor()).toBe(8 * SECOND)
  })

  it('does not forget what counted before the sleep', () => {
    const a = anna('ben')
    a.own.answered(a.now())
    a.own.lost()
    a.runs(12 * SECOND)
    a.sleep(MINUTE)
    a.own.room(['anna'], a.now(), false)
    a.enter('ben')
    // 12 seconds, or more: 20 from the last answer.
    a.live(60 * SECOND)
    expect(a.own.stop()).toBeNull()
    a.live(8 * SECOND)
    expect(a.own.stop()).toBe('missing')
  })

  it('counts such a sleep as time away', () => {
    const a = anna('ben')
    a.own.lost()
    a.sleep(MINUTE)
    expect(a.own.needsNewKey()).toBe(true)
  })

  it('does not age a key because the wall clock was set', () => {
    const a = anna('ben')
    for (const step of [5 * 60 * MINUTE, -9 * 60 * MINUTE]) {
      a.sleep(step)
      a.own.answered(a.now())
      expect(a.own.stop()).toBeNull()
      expect(a.own.needsNewKey()).toBe(false)
    }
  })
})

describe('the permission to send (rule 8)', () => {
  it('is never longer than the next limit', () => {
    const a = anna('ben')
    a.own.seat('ben', false)
    a.live(76 * SECOND)
    expect(a.own.sendFor()).toBe(4 * SECOND)
    a.own.seat('ben', true)
    expect(a.own.sendFor()).toBe(LEASE_MS)
    a.wait(9 * SECOND)
    expect(a.own.sendFor()).toBe(LEASE_MS)
    a.wait(6 * SECOND)
    expect(a.own.sendFor()).toBe(5 * SECOND)
  })
})

describe('heartbeats (rule 9)', () => {
  it('goes out every 5 minutes, when somebody comes in, and after every reconnect', () => {
    const a = anna('ben')
    expect(a.own.takeBeat()).toBe(true)
    a.live(HEARTBEAT_MS - 1)
    expect(a.own.takeBeat()).toBe(false)
    a.wait(1)
    expect(a.own.takeBeat()).toBe(true)
    a.follow('anna', 'ben:2')
    expect(a.own.takeBeat()).toBe(false)
    a.follow('anna', 'ben:2', 'cleo')
    expect(a.own.takeBeat()).toBe(true)
    a.own.lost()
    expect(a.own.takeBeat()).toBe(false)
    a.own.room(['anna', 'ben', 'cleo'], a.now(), true)
    expect(a.own.takeBeat()).toBe(true)
    expect(a.own.takeBeat()).toBe(false)
  })

  it('does not go out with a key that is too old, or when nobody else is there', () => {
    const a = anna('ben')
    a.live(OWN_KEY_MS)
    expect(a.own.takeBeat()).toBe(false)
    a.follow('anna:2')
    expect(a.own.takeBeat()).toBe(false)
    a.follow('anna:2', 'ben#2')
    expect(a.own.takeBeat()).toBe(true)
  })

  it('counts for a state that is over, dated to its end when it is about a removal', () => {
    const a = annaBefore('ben')
    a.live(10 * MINUTE, ['ben'])
    a.follow('anna:2', 'ben')
    a.live(15 * MINUTE, ['ben'])
    a.follow('anna:3', 'ben')
    a.beat('ben', 'ben', 8)
    // Heard at the 10th minute, not at its beginning and not now.
    a.live(4.5 * MINUTE, ['ben'])
    expect(a.own.refusesRemoval('ben')).toBe(true)
    a.wait(1)
    expect(a.own.refusesRemoval('ben')).toBe(false)
  })

  it('of a state from before I came in again says nothing', () => {
    const a = annaBefore('ben')
    a.follow('anna:2', 'ben')
    a.follow('anna:3', 'ben')
    a.live(30 * MINUTE)
    a.enter('ben')
    a.beat('ben', 'ben', 8, a.now() + 1)
    expect(a.own.refusesRemoval('ben')).toBe(true)
  })

  it('does not count when it is a copy, from another leaf, or from before I came in', () => {
    const a = anna('ben')
    a.beat('ben', 'ben', 7, 100)
    a.live(ABSENT_MS + 1, ['ben'])
    a.beat('ben', 'ben', 7, 100)
    a.beat('ben', 'ben', 6, 200)
    a.beat('ben', 'ben#2', 7, 300)
    a.beat('cleo', 'cleo', 7, 300)
    expect(a.own.toRemove(true)).toEqual(['ben'])
    a.beat('ben', 'ben', 7, 201)
    expect(a.own.toRemove(true)).toEqual([])
  })
})

describe('the removal of a silent member (rule 9)', () => {
  it('is for the lead after 20 minutes, for everybody else a minute later', () => {
    const a = anna('ben', 'cleo')
    a.live(ABSENT_MS, ['ben'])
    expect(a.own.toRemove(true)).toEqual([])
    a.wait(1)
    expect(a.own.toRemove(true)).toEqual(['ben'])
    expect(a.own.toRemove(false)).toEqual([])
    a.live(MINUTE, ['ben'])
    expect(a.own.toRemove(false)).toEqual(['ben'])
  })

  it('leaves out who is not connected: that one is removed for having left', () => {
    const a = anna('ben')
    a.live(ABSENT_MS + 1, ['ben'])
    a.own.seat('ben', false)
    expect(a.own.toRemove(true)).toEqual([])
  })

  it('waits until a newcomer had time to hear everybody, but not for ever', () => {
    const a = anna('ben')
    a.live(ABSENT_MS, ['ben'])
    a.follow('anna:2', 'ben', 'cleo')
    a.live(150 * SECOND, ['ben'])
    expect(a.own.toRemove(true)).toEqual([])
    a.wait(1)
    expect(a.own.toRemove(true)).toEqual(['ben'])
    // 22.5 minutes are over. Somebody new comes in every 2 minutes.
    for (let i = 0; i < 9; i++) {
      a.follow('anna:3', 'ben', 'cleo', `dan#${i}`)
      a.live(2 * MINUTE, ['ben'])
      expect(a.own.toRemove(true)).toEqual(i < 8 ? [] : expect.arrayContaining(['ben']))
    }
  })

  it('is refused by whoever heard the member in the last 19.5 minutes', () => {
    const a = annaBefore('ben')
    a.live(MINUTE)
    a.live(19.5 * MINUTE, ['ben'])
    expect(a.own.refusesRemoval('ben')).toBe(true)
    a.wait(1)
    expect(a.own.refusesRemoval('ben')).toBe(false)
  })

  it('is refused for 2 minutes by whoever was let in again, in which it hears everybody who is awake', () => {
    const a = annaBefore('ben')
    a.live(MINUTE)
    a.enter('ben')
    a.live(2 * MINUTE, ['ben'])
    expect(a.own.refusesRemoval('ben')).toBe(true)
    a.wait(1)
    expect(a.own.refusesRemoval('ben')).toBe(false)
  })

  it('is not refused for a member that is not connected or not in my tree', () => {
    const a = annaBefore('ben')
    expect(a.own.refusesRemoval('ben')).toBe(true)
    expect(a.own.refusesRemoval('cleo')).toBe(false)
    a.own.seat('ben', false)
    expect(a.own.refusesRemoval('ben')).toBe(false)
  })
})

describe('a member that does not renew its key, or shows only with that that it is there (rules 8 and 9)', () => {
  it('does not silence me with heartbeats that are worth nothing, as long as it renews', () => {
    const a = annaBefore('ben')
    for (let i = 2; i < 8; i++) {
      a.live(41 * MINUTE, ['ben'])
      expect(a.own.stop()).toBe('own-key')
      a.follow(`anna:${i}`, `ben:${i}`)
      expect(a.own.stop()).toBeNull()
      expect(a.own.toRemove(true)).toEqual([])
    }
  })

  it('is to be taken out after 42 minutes, by the lead first, however well I hear it', () => {
    const a = annaBefore('ben', 'cleo')
    a.live(30 * MINUTE)
    a.follow('anna:2', 'ben', 'cleo:2')
    a.live(12 * MINUTE - 1)
    expect(a.own.toRemove(true)).toEqual([])
    a.wait(1)
    expect(a.own.toRemove(true)).toEqual(['ben'])
    expect(a.own.toRemove(false)).toEqual([])
    a.live(MINUTE)
    expect(a.own.toRemove(false)).toEqual(['ben'])
    // Nobody has stopped yet.
    expect(a.own.stop()).toBeNull()
  })

  it('is to be taken out although somebody new comes in all the time', () => {
    const a = annaBefore('ben')
    for (let i = 0; i < 21; i++) {
      expect(a.own.toRemove(true)).toEqual([])
      a.live(2 * MINUTE)
      a.follow('anna:2', 'ben', `dan#${i}`)
    }
    expect(a.own.toRemove(true)).toEqual(['ben'])
  })

  it('may be taken out from 40 minutes on, so I do not complain about a lead that heard of the renewal earlier', () => {
    const a = annaBefore('ben')
    a.live(40 * MINUTE - 1)
    expect(a.own.refusesRemoval('ben')).toBe(true)
    a.wait(1)
    expect(a.own.refusesRemoval('ben')).toBe(false)
    a.follow('anna:2', 'ben:2')
    expect(a.own.refusesRemoval('ben')).toBe(true)
  })

  it('may be taken out at any time when I do not know how old its key is', () => {
    const a = anna('ben')
    a.live(MINUTE)
    expect(a.own.refusesRemoval('ben')).toBe(false)
    a.follow('anna:2', 'ben:2')
    expect(a.own.refusesRemoval('ben')).toBe(true)
    // It was renewed while I was not in the group.
    a.enter('ben:3')
    a.live(MINUTE)
    expect(a.own.refusesRemoval('ben')).toBe(false)
  })
})

it('the limits are those of the page', () => {
  expect([MISSING_MS, SILENT_MS, OWN_KEY_MS, REMOVE_KEY_MS, OTHER_KEY_MS, AWAY_MS, WORD_MS, LEASE_MS]).toEqual([80 * SECOND, 45 * MINUTE, 40 * MINUTE, 42 * MINUTE, 75 * MINUTE, 15 * SECOND, 20 * SECOND, 10 * SECOND])
})

it('a page may miss three renewals in a row before its permission runs out', () => {
  expect(LEASE_MS).toBeGreaterThan(4 * PERMIT_EVERY_MS)
})
