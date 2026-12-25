import type { CallListener, MediaCall } from './api'
import { mediaUserId } from './bounds'
import { clock } from './clock'
import { GroupLine, type LineStep } from './groupLine'
import { createMediaGuard, type MediaGuard } from './guard'
import { Hearing } from './hearing'
import { mediaTiming } from './lifetime'
import type { Enter } from './lineMessages'
import { PERMIT_EVERY_MS } from './sendPermit'
import { mediaSealingSupported } from './support'

/**
 * A server that knows the media group answers a voice_join with the room. Without that for so long it is another one, if
 * it answered a ping sent after the voice_join: a connection keeps the order. Else its answer may still wait to be read,
 * because the page was frozen or the computer slept, or the line is dead.
 */
export const ROOM_WAIT_MS = 15_000
/** Without keys for a moment, as after every drop, is no news. For longer the member has to know. */
export const APART_NOTICE_MS = 10_000

type Timer = ReturnType<typeof setTimeout>

/**
 * One stay in a Talk. It gives the media group (GroupLine) its time and its
 * messages, and the frame worker the keys and the permission to send that come
 * out of it.
 */
class Stay {
  private readonly opened: Promise<GroupLine | null>
  private line: GroupLine | null = null
  private over = false
  private readonly timers: Timer[]
  private wake: Timer | undefined
  /** I came in at `since` (of the media clock), and wait for the room. */
  private roomWait: { since: number, timer: Timer, isLong: boolean, isServerThere: boolean } | null = null
  /** The first voice_join is on its way: from now on the others should hear me. */
  private entered = false
  /** Since when I have had no keys to send with. */
  private apartSince: number | null = null

  constructor(readonly channelId: string, readonly userId: string, private readonly guard: MediaGuard, private readonly hearing: Hearing, private readonly tell: () => CallListener | null) {
    this.opened = GroupLine.open(userId, channelId).then(line => this.line = line)
    this.timers = [
      setInterval(() => { this.permit() }, PERMIT_EVERY_MS),
      setInterval(() => { this.run(line => line.tick()) }, mediaTiming().maintenanceMs),
    ]
  }

  async enter(): Promise<Enter | null> {
    const group = await this.opened.then(line => line?.enter() ?? null)
    if (this.over || !group) return null
    this.entered = true
    this.endRoomWait()
    this.roomWait = { since: clock.now(), timer: setTimeout(() => { this.doubtServer({ isLong: true }) }, ROOM_WAIT_MS), isLong: false, isServerThere: false }
    return group
  }

  lost() {
    this.endRoomWait()
    clearTimeout(this.wake)
    void this.opened.then(line => line?.lost())
  }

  receive(type: string, n: number, body: unknown) {
    if (type === 'media_room') this.endRoomWait()
    this.run(line => line.receive(type, n, body))
  }

  answered(sentAt: number) {
    if (this.roomWait && sentAt > this.roomWait.since) this.doubtServer({ isServerThere: true })
    this.line?.clock.answered(sentAt)
    this.permit()
  }

  end() {
    this.over = true
    this.timers.forEach(clearInterval)
    clearTimeout(this.wake)
    this.endRoomWait()
    void this.opened.then(line => line?.close())
    this.hearing.clear()
    this.guard.reset()
    this.tell()?.verification(null)
  }

  private doubtServer(what: { isLong: true } | { isServerThere: true }) {
    const wait = this.roomWait
    if (!wait) return
    Object.assign(wait, what)
    if (!wait.isLong || !wait.isServerThere) return
    this.endRoomWait()
    this.tell()?.unanswered()
  }

  private endRoomWait() {
    clearTimeout(this.roomWait?.timer)
    this.roomWait = null
  }

  /** GroupLine does one thing after the other, in the order in which it is asked. */
  private run(what: (line: GroupLine) => Promise<LineStep>) {
    void this.opened.then(line => line && !this.over ? what(line) : null).then((step) => {
      // One that ends after the member left belongs to nobody.
      if (step && !this.over) this.apply(step)
    })
  }

  private apply({ out, keys, wakeAt, reconnect }: LineStep) {
    for (const message of out) this.tell()?.send(this.channelId, message)
    if (keys !== undefined) this.use(keys)
    this.permit()
    clearTimeout(this.wake)
    if (wakeAt !== null) this.wake = setTimeout(() => { this.run(line => line.act()) }, Math.max(0, wakeAt - clock.now()))
    if (reconnect) this.tell()?.reconnect()
  }

  private use(keys: NonNullable<LineStep['keys']> | null) {
    if (keys) {
      if (keys.entered) this.hearing.clear()
      this.guard.setKey(keys.epoch, keys.key, keys.entered, keys.soft)
      this.tell()?.key()
    } else this.guard.dropKeys()
    this.tell()?.verification(keys?.verification ?? null)
  }

  /** Lets the frames go for as long as my own clock allows, and says when it does not. */
  private permit() {
    const reason = this.line ? this.line.clock.stop() : 'apart'
    this.guard.maySend(this.line?.clock.sendFor() ?? 0)
    const now = clock.now()
    this.apartSince = reason === 'apart' && this.entered ? this.apartSince ?? now : null
    if (reason !== 'apart' || (this.apartSince !== null && now - this.apartSince >= APART_NOTICE_MS)) this.tell()?.paused(reason)
  }
}

/** The call the browser runs. Tests install a double in front of it. */
export function lineMediaCall(guard: MediaGuard = createMediaGuard()): MediaCall {
  const hearing = new Hearing()
  let stay: Stay | null = null
  let listener: CallListener | null = null
  const stop = () => {
    stay?.end()
    stay = null
  }
  guard.onStats(senders => { hearing.note(senders) })

  return {
    start(channelId, userId) {
      stop()
      const [channel, user] = [mediaUserId(channelId), mediaUserId(userId)]
      if (channel && user) stay = new Stay(channel, user, guard, hearing, () => listener)
    },
    stop,
    enter: () => stay?.enter() ?? Promise.resolve(null),
    lost: () => stay?.lost(),
    receive: (type, n, body) => stay?.receive(type, n, body),
    answered: sentAt => stay?.answered(sentAt),
    listen(next) { listener = next },
    protectSender: (sender, source, layer, dtx) => stay !== null && guard.armSender(sender, stay.channelId, stay.userId, source, layer, dtx),
    prepareIncoming: receiver => stay !== null && !!receiver && guard.armReceiver(receiver, stay.channelId, null),
    protectIncoming(receiver, senderId, source) {
      const id = mediaUserId(senderId)
      return stay !== null && !!receiver && !!id && guard.armReceiver(receiver, stay.channelId, id, source)
    },
    canSeal: mediaSealingSupported,
    unreadableSince: () => hearing.since(),
    carried: line => guard.carried(line),
  }
}
