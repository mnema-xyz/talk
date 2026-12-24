// Members of one Talk who reload while others stay, on production timing and a
// fake clock, with the real call (browserMediaCall on the real MediaGroup, real
// MLS) in every tab. What a plain simulator leaves out is here:
//   - the time between the start of the call and voice_join (page load,
//     microphone, ICE): the group's timers run, its wires wait (mediaRoom.ts),
//     and the hub relays nothing to it;
//   - media: every joined member that is not muted seals a frame a second, and
//     whether a frame opens at another member is judged by comparing the
//     safety codes of the epochs they hold (the worker's retention times
//     included). That is what the call's "I fell behind" evidence is built on.
// The relay is honest: in order, lossless, RELAY_MS. A hostile member is one
// that sends frames nobody can open.
import { vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { PREVIOUS_EPOCH_MS, STALE_SEAL_MS } from './bounds'
import { browserMediaCall, mediaSettled } from './browserCall'
import { decodeWire } from './callEngine'
import { wireKind } from './groupRoom.fixture'
import { holdWire } from './heldWires'
import type { MediaCall } from './api'
import { MediaGroup } from './group'
import type { FrameStats, MediaGuard } from './guard'
import type { MediaVerification } from './verify'
import { forgottenMembers, SEAT_GRACE_MS, type LostConnection } from '../../stores/voice/awaited'
import { momentNow, type Moment } from '../../shared/lib/moment'

export const TALK_CHANNEL = fixtureId(9999)
export const RELAY_MS = 30
export const PAGE_LOAD_MS = 600
/** How far apart the pings of a tab in a call are. */
export const PING_MS = 5000
const EMPTY = new Uint8Array(0)
const STATS_MS = 1000
const START = Date.UTC(2026, 0, 1)

export interface TalkTab {
  id: string
  call: MediaCall
  group: MediaGroup | null
  joined: boolean
  held: string[]
  current: MediaVerification | null
  staleAt: number | null
  /** Safety codes of epochs this tab left and may still open, by `${epoch}:${code}`. */
  readonly opens: Map<string, { epoch: number, until: number }>
  stats: (senders: Record<string, FrameStats>) => void
  /** How many times the call started over by itself (keys none after keys), and when (ms of the talk). */
  startOvers: number
  startOverAt: number[]
  closed: boolean
  /** The key packages and the commits it sent, by time (ms of the talk). */
  offeredAt: number[]
  committedAt: number[]
  /** The socket is down: what the call sends is lost, not held. */
  down: boolean
  /** The tab has read whom the server lists since its socket is open. */
  listed: boolean
  /** The tab runs the version before this one. */
  old: boolean
  /** Whom it waits for after a restart (stores/voice/awaited.ts). */
  awaited: string[]
}

export interface TalkOptions {
  /** Ids whose members send no frames (muted or listen-only). */
  silent?: readonly string[]
  /** Ids whose members send frames that nobody can open, whatever the group says. */
  garbage?: readonly string[]
  /** Ids whose members send no handshake once the Talk has formed: they never let anyone in. */
  unanswering?: readonly string[]
  /** Ids of tabs that still run the version before this one: their frame worker says nothing about unreadable frames, they never ask the lowest id to let them in, and they wait for nobody after a restart. */
  old?: readonly string[]
  /** Members speak this long every this often (ms), each at an offset of its own; unset: always. */
  sparse?: { speakMs: number, everyMs: number }
  /** Called with a line for every event worth a trace. */
  trace?: (line: string) => void
}

export function epochKey(v: MediaVerification | null): string | null {
  return v ? `${v.epoch}:${v.code}` : null
}

/** The version before neither asks the lowest id from inside its group nor, being that id, shows that it holds one, and it lets in whoever asks one by one. */
function makeOld(group: MediaGroup) {
  const inner = group as unknown as { askers: Map<string, unknown>, replaceMember(id: string, keyPackage: unknown): Promise<Uint8Array[]> }
  const commitSwaps = async () => {
    const wires: Uint8Array[] = []
    for (const [id, keyPackage] of inner.askers) wires.push(...await inner.replaceMember(id, keyPackage))
    inner.askers.clear()
    return wires
  }
  Object.assign(group, { askLead: () => Promise.resolve(null), showGroup: () => Promise.resolve([]), commitSwaps })
}

export class ReloadTalk {
  now = 0
  readonly tabs = new Map<string, TalkTab>()
  /** Who the server lists, with the time each came in. */
  private stays: Record<string, { joined_at: string }> = {}
  private jobs: { at: number, run: () => Promise<void> | void }[] = []
  private starting: TalkTab | null = null
  private readonly restore: (() => void)[] = []
  private silent: Set<string>
  private garbage: Set<string>
  private old: Set<string>
  private formed = false
  restartedAt: number | null = null
  /** Who is still a member of the community (a ban ends that). */
  private readonly members: Set<string>

  constructor(readonly ids: string[], private readonly options: TalkOptions = {}) {
    this.silent = new Set(options.silent)
    this.garbage = new Set(options.garbage)
    this.old = new Set(options.old)
    this.members = new Set(ids)
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'], now: START })
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const open = MediaGroup.open.bind(MediaGroup)
    const spy = vi.spyOn(MediaGroup, 'open').mockImplementation(async (userId, channelId, timing) => {
      const tab = this.starting
      const group = await open(userId, channelId, timing)
      if (tab && group) tab.group = group
      if (tab?.old && group) makeOld(group)
      return group
    })
    this.restore.push(() => { random.mockRestore(); spy.mockRestore(); vi.useRealTimers() })
  }

  private get roster(): string[] { return Object.keys(this.stays).sort() }

  private seat(id: string) { this.stays = { ...this.stays, [id]: this.stays[id] ?? { joined_at: `stay ${this.now}` } } }

  /** The roster changed: every tab that is connected learns it. */
  private announce() {
    for (const tab of this.tabs.values()) if (!tab.closed && tab.listed) this.tell(tab)
  }

  private tell(tab: TalkTab) {
    tab.awaited = tab.awaited.filter(id => !this.stays[id] && this.members.has(id))
    tab.call.roster(this.roster, tab.awaited)
  }

  private note(text: string) { this.options.trace?.(`${(this.now / 1000).toFixed(3).padStart(8)} ${text}`) }

  after(ms: number, run: () => Promise<void> | void) {
    this.jobs.push({ at: this.now + ms, run })
    this.jobs.sort((a, b) => a.at - b.at)
  }

  private guardFor(hold: { stats: (senders: Record<string, FrameStats>) => void, empty: () => void }): MediaGuard {
    return {
      armSender: () => true, armReceiver: () => true, setKey: () => undefined, staleKeys: () => undefined, reset: () => hold.empty(),
      onStats: (listener) => { hold.stats = listener },
    }
  }

  private keysChanged(tab: TalkTab, v: MediaVerification | null) {
    const left = epochKey(tab.current)
    if (!v) tab.staleAt ??= this.now
    else {
      if (left && left !== epochKey(v) && tab.current) tab.opens.set(left, { epoch: tab.current.epoch, until: this.now + PREVIOUS_EPOCH_MS })
      tab.current = v
      tab.staleAt = null
    }
    if (!v && !tab.closed) {
      tab.startOvers++
      tab.startOverAt.push(this.now)
    }
    this.note(`${tab.id.slice(-2)} keys ${v ? `${epochKey(v)} {${v.members.map(m => Number.parseInt(m.slice(-12), 16)).join(',')}}` : 'none'}`)
  }

  /** The call starts: the group opens and learns the roster; the join is still to come. */
  async start(id: string) {
    const hold = { stats: (_senders: Record<string, FrameStats>) => undefined as void, empty: () => undefined as void }
    const call = browserMediaCall(this.guardFor(hold))
    const tab: TalkTab = { id, call, group: null, joined: false, held: [], current: null, staleAt: null, opens: new Map(), stats: senders => hold.stats(senders), startOvers: 0, startOverAt: [], offeredAt: [], committedAt: [], closed: false, down: false, listed: true, old: this.old.has(id), awaited: [] }
    this.tabs.set(id, tab)
    // A call that starts anew ends the frame worker, and all keys with it.
    hold.empty = () => { Object.assign(tab, { current: null, staleAt: null }); tab.opens.clear() }
    call.onWire((_channel, wire) => this.send(tab, wire))
    call.onVerification(v => this.keysChanged(tab, v))
    this.open(tab)
    await this.settle()
    this.note(`${id.slice(-2)} start`)
  }

  private open(tab: TalkTab) {
    this.starting = tab
    tab.call.start(TALK_CHANNEL, tab.id)
    this.starting = null
    this.tell(tab)
  }

  private send(tab: TalkTab, wire: string) {
    if (tab.closed || tab.down) return
    if (!tab.joined) {
      holdWire(tab.held, wire)
      return
    }
    this.relay(tab, wire)
  }

  private relay(from: TalkTab, wire: string) {
    const raw = decodeWire(wire)
    const kind = raw ? wireKind(raw) : 'other'
    if (this.formed && this.options.unanswering?.includes(from.id)) return
    if (kind === 'key-package') from.offeredAt.push(this.now)
    if (kind === 'commit') from.committedAt.push(this.now)
    if (kind !== 'heartbeat' && kind !== 'capability') this.note(`${from.id.slice(-2)} sends ${kind}`)
    const to = [...this.tabs.values()].filter(tab => tab !== from && tab.joined && !tab.closed)
    this.after(RELAY_MS, () => {
      for (const tab of to) if (!tab.closed) tab.call.receive(from.id, wire)
    })
  }

  /** voice_join went out: the held wires follow it. */
  join(id: string) {
    const tab = this.tabs.get(id) as TalkTab
    tab.joined = true
    this.note(`${id.slice(-2)} join`)
    for (const wire of tab.held.splice(0)) this.relay(tab, wire)
  }

  async unload(id: string) {
    const tab = this.tabs.get(id) as TalkTab
    tab.closed = true
    tab.joined = false
    tab.call.stop()
    await mediaSettled(tab.call)
    this.note(`${id.slice(-2)} unload`)
  }

  /** The members take their seats one after another, three seconds apart (`together` at a time), and the Talk settles. */
  async form(together = 1) {
    for (let next = 0; next < this.ids.length; next += next ? together : 1) {
      for (const id of this.ids.slice(next, next + (next ? together : 1))) {
        this.seat(id)
        this.announce()
        await this.start(id)
        this.join(id)
      }
      await this.run(3000, 100)
    }
    await this.run(40_000, 100)
    this.formed = true
  }

  /** The tab goes at `at` ms from now, its page loads for PAGE_LOAD_MS, the join comes `joinAfter` later. The seat is kept: nobody's roster changes. */
  reload(id: string, at: number, joinAfter: number) {
    this.after(at, () => this.unload(id))
    this.after(at + PAGE_LOAD_MS, () => this.start(id))
    this.after(at + PAGE_LOAD_MS + joinAfter, () => this.join(id))
  }

  /** The member leaves the Talk `at` ms from now and comes back `away` ms later, with a new page. */
  leave(id: string, at: number, away: number) {
    this.after(at, async () => { await this.unload(id); this.vacate(id) })
    this.after(at + away, async () => {
      this.seat(id)
      this.announce()
      await this.start(id)
      this.join(id)
    })
  }

  /** From now on nobody can open the frames of the member, whatever the group says. */
  sendsGarbage(id: string) { this.garbage.add(id) }

  /** From its next page load on, the member's tab runs this version. */
  update(id: string) { this.old.delete(id) }

  /** The member is banned: its connection and its seat go, and every client that is connected learns both at once. */
  ban(id: string) {
    this.members.delete(id)
    this.kick(id)
  }

  /** The member is removed from the Talk, and stays a member of the community. */
  kick(id: string) {
    const tab = this.tabs.get(id) as TalkTab
    tab.down = true
    tab.joined = false
    this.vacate(id)
  }

  /** The member's socket drops for `ms`; the server runs on and keeps its seat. */
  dropSocket(id: string, ms: number) {
    const tab = this.tabs.get(id) as TalkTab
    const lost = this.disconnect(tab)
    this.after(ms, () => this.comeBack(tab, lost))
  }

  /**
   * The member's laptop sleeps for `ms` and notices only at the wake that its connection is gone. Its monotonic clock
   * stood still. `gone`: the server gave its seat up meanwhile.
   */
  sleep(id: string, ms: number, gone: boolean) {
    const tab = this.tabs.get(id) as TalkTab
    const lost = this.disconnect(tab)
    if (gone) this.after(SEAT_GRACE_MS, () => this.vacate(id))
    this.after(ms, () => this.comeBack(tab, { ...lost, heard: { ...lost.heard, mono: lost.heard.mono + ms } }))
  }

  /** The seat goes, and every client that is connected learns it. */
  private vacate(id: string) {
    this.stays = Object.fromEntries(Object.entries(this.stays).filter(([other]) => other !== id))
    this.after(RELAY_MS, () => this.announce())
  }

  private disconnect(tab: TalkTab): LostConnection {
    // The server has just missed answering the next ping: its last sign is as old as it can be (stores/socket.ts).
    const now = momentNow()
    const heard: Moment = { mono: now.mono - PING_MS, wall: now.wall - PING_MS }
    tab.joined = false
    tab.down = true
    tab.listed = false
    tab.held.length = 0
    return { heard, channelId: TALK_CHANNEL, rooms: { [TALK_CHANNEL]: this.stays } }
  }

  /**
   * The server restarts: it forgets who is in the Talk, and each tab comes back after its own wait (`waits`, ms from
   * now; a tab without one never does). Its connection drops now, and it learns who is listed when it is back; the
   * list fills up as the others follow. What a tab sends meanwhile is lost. Each tab resumes its call when it is back.
   */
  restart(waits: ReadonlyMap<string, number>) {
    const lost = new Map([...this.tabs.values()].map(tab => [tab.id, this.disconnect(tab)]))
    this.restartedAt = this.now
    this.stays = {}
    for (const [id, wait] of waits) {
      const tab = this.tabs.get(id) as TalkTab
      this.after(wait, () => { if (!tab.closed && this.members.has(id)) this.comeBack(tab, lost.get(id) as LostConnection) })
    }
  }

  /** The socket is open: the tab joins and resumes at once, and then reads whom the server lists (whoever is back before it). */
  comeBack(tab: TalkTab, lost: LostConnection) {
    tab.down = false
    tab.joined = true
    tab.call.resume()
    this.note(`${tab.id.slice(-2)} back`)
    this.after(RELAY_MS, () => {
      if (tab.closed) return
      tab.listed = true
      if (!tab.old) this.readFirstList(tab, lost)
      this.tell(tab)
      this.seat(tab.id)
      this.announce()
    })
  }

  /** What stores/voice/awaited.ts and the call make of the first list. */
  private readFirstList(tab: TalkTab, lost: LostConnection) {
    const mine = lost.rooms[TALK_CHANNEL]?.[tab.id]?.joined_at
    if (mine && this.stays[tab.id]?.joined_at === mine) return
    const forgotten = forgottenMembers(tab.id, lost, { [TALK_CHANNEL]: this.stays })
    if (!forgotten) return this.open(tab)
    tab.awaited = forgotten
    if (forgotten.length) this.after(SEAT_GRACE_MS - (Date.now() - lost.heard.wall), () => { tab.awaited = []; if (!tab.closed) this.tell(tab) })
  }

  private async settle() {
    for (let round = 0; round < 2; round++) {
      for (const tab of this.tabs.values()) {
        if (tab.closed) continue
        await mediaSettled(tab.call)
        await tab.group?.receive('', EMPTY)
      }
    }
  }

  private sealing(tab: TalkTab): MediaVerification | null {
    if (tab.closed || !tab.joined || !tab.current) return null
    if (tab.staleAt !== null && this.now - tab.staleAt > STALE_SEAL_MS) return null
    return tab.current
  }

  private speaking(tab: TalkTab): boolean {
    const sparse = this.options.sparse
    if (!sparse) return true
    const offset = (Number.parseInt(tab.id.slice(-2), 16) * 3700) % sparse.everyMs
    return (this.now + offset) % sparse.everyMs < sparse.speakMs
  }

  private holds(tab: TalkTab, key: string): boolean {
    if (epochKey(tab.current) === key) return true
    return (tab.opens.get(key)?.until ?? 0) > this.now
  }

  private newestHeld(tab: TalkTab): number {
    let newest = tab.current?.epoch ?? -1
    for (const held of tab.opens.values()) if (held.until > this.now) newest = Math.max(newest, held.epoch)
    return newest
  }

  /** What `tab`'s frame worker reports this second about the frames of `publisher`; null when none arrive. */
  private statsOf(tab: TalkTab, publisher: TalkTab, newest: number): FrameStats | null {
    const sealed = this.sealing(publisher)
    if (!sealed || this.silent.has(publisher.id) || !this.speaking(publisher)) return null
    const unread: FrameStats = { opened: 0, newer: 0, epoch: -1, legacy: 0, unreadable: tab.old ? 0 : 20 }
    if (this.garbage.has(publisher.id)) return unread
    if (this.holds(tab, epochKey(sealed) as string)) return { opened: 20, newer: 0, epoch: sealed.epoch, legacy: 0, unreadable: 0 }
    return sealed.epoch > newest ? { ...unread, newer: 20, epoch: sealed.epoch } : unread
  }

  /** Every tab in the Talk hears from its frame worker about all the others. */
  private reportStats() {
    for (const tab of this.tabs.values()) {
      if (tab.closed || !tab.joined) continue
      const newest = this.newestHeld(tab)
      const senders: Record<string, FrameStats> = {}
      for (const publisher of this.tabs.values()) {
        const stats = publisher === tab ? null : this.statsOf(tab, publisher, newest)
        if (stats) senders[publisher.id] = stats
      }
      tab.stats(senders)
    }
  }

  async run(ms: number, step: number) {
    for (let done = 0; done < ms; done += step) {
      this.now += step
      vi.advanceTimersByTime(step)
      while (this.jobs[0] && this.jobs[0].at <= this.now) await this.jobs.shift()?.run()
      if (this.now % STATS_MS < step) this.reportStats()
      await this.settle()
    }
  }

  /** The tabs that are in the Talk and hold keys, by what they hold. */
  views(): Map<string, string> {
    return new Map(this.ids.map(id => [id, epochKey(this.tabs.get(id)?.current ?? null) ?? 'none']))
  }

  agreed(among: readonly string[] = this.ids): boolean {
    const views = among.map(id => this.views().get(id))
    return views.every(view => view !== 'none' && view === views[0])
  }

  /** `id` has no key it would still seal with. */
  sealsNothing(id: string): boolean {
    const tab = this.tabs.get(id)
    return !tab || this.sealing(tab) === null
  }

  /** Who holds the keys that `id` uses, by its own account. */
  holders(id: string): readonly string[] {
    return this.tabs.get(id)?.current?.members ?? []
  }

  /** Runs until `done`, looking every `step` ms; the ms it took, or Infinity after `limit`. */
  async until(done: () => boolean, limit: number, step = 50): Promise<number> {
    const from = this.now
    while (!done()) {
      if (this.now - from >= limit) return Infinity
      await this.run(step, step)
    }
    return this.now - from
  }

  /** How long until everybody holds one key again, in seconds; `limit` ms when never. */
  async healedAfter(limit: number): Promise<number> {
    const from = this.now
    // The reloads themselves: nobody can agree before the last of them has joined.
    await this.run(6000, 100)
    while (!this.agreed() && this.now - from < limit) await this.run(1000, 250)
    return (this.now - from) / 1000
  }

  async close() {
    for (const tab of this.tabs.values()) {
      if (tab.closed) continue
      tab.call.stop()
      await mediaSettled(tab.call)
    }
    for (const undo of this.restore) undo()
  }
}

