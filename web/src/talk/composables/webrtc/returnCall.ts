// How long the server has been gone decides a call that comes back by itself (doc/talks.md).
// The wall clock goes on while the machine sleeps; the monotonic one may not. When the wall clock was set back, the
// page cannot tell how long it was, so the call is over.
import { t } from '../../../i18n'
import { clock } from '../../../lib/media/clock'
import { useToastStore } from '../../../stores/toast'
import { useSocketStore } from '../../../stores/socket'
import { stopCamera } from './camera'
import { stopScreenShare } from './screen'
import type { Cx } from './state'

/** A call gone for up to this long comes back as it was. */
export const AS_IT_WAS_MS = 2 * 60_000
/** One gone for longer than this does not come back by itself. */
export const TAKE_UP_MS = 10 * 60_000
/** The two clocks of a device that neither slept nor was set differ by less than this. */
const CLOCKS_AGREE_MS = 2000

/** One moment on both clocks of this device. */
export interface Heard { mono: number, wall: number }

export function stamp(): Heard {
  return { mono: clock.now(), wall: clock.wall() }
}

/** The last sign the server gave: the moment the newest answered ping was sent. */
export function serverHeard(): Heard {
  return useSocketStore().transport().lastHeard
}

/**
 * The start of a wait for the socket. A wait that is still the same one (no answer since it began) keeps its start, so
 * two gaps with no answer between them add up. An answer after it began starts a new wait.
 */
export function waitBegan(previous: Heard | null): Heard {
  if (previous !== null && serverHeard().wall <= previous.wall) return previous
  return stamp()
}

/** Ms since `then` by the wall clock. Infinity when that clock was set back, as far as the page can tell. */
export function goneFor(then: Heard): number {
  const wall = clock.wall() - then.wall
  const mono = clock.now() - then.mono
  if (wall < mono - CLOCKS_AGREE_MS || wall < 0) return Number.POSITIVE_INFINITY
  return wall
}

function returnKind(then: Heard): 'as it was' | 'closed' | 'over' {
  const gone = goneFor(then)
  if (gone > TAKE_UP_MS) return 'over'
  if (gone > AS_IT_WAS_MS) return 'closed'
  return 'as it was'
}

/** Mutes when the microphone was or would be open, and ends camera and screen share. Says only what changed. */
function closeForMinutes(cx: Cx, micOn: boolean) {
  const said: string[] = []
  // Already muted, deafened included: toggling would open the microphone.
  if (micOn && !cx.voice.isMuted) {
    cx.voice.toggleMute()
    said.push(t('voice.backMuted'))
  }
  const cameraOn = cx.voice.isCameraOn || !!cx.st.localCameraStream.value
  const screenOn = cx.voice.isScreenSharing || !!cx.st.localScreenStream.value
  stopCamera(cx)
  stopScreenShare(cx)
  if (cameraOn) said.push(t('voice.backCameraOff'))
  if (screenOn) said.push(t('voice.backScreenEnded'))
  if (said.length) useToastStore().info(said.join(' '), { detail: t('voice.backAfterMinutes') })
}

/**
 * Whether the call may go on. `since` is the last sign of the server, or when a join began to wait. `micOn` is a
 * microphone that is open or still on its way: it would open by itself. `rejoin` is the Join button when it is over.
 */
export function allowReturn(cx: Cx, since: Heard, micOn: boolean, rejoin: () => void): boolean {
  const kind = returnKind(since)
  if (kind === 'over') {
    useToastStore().info(t('voice.goneLong'), {
      duration: 0,
      stays: true,
      action: { label: t('voice.join'), onClick: rejoin },
    })
    return false
  }
  if (kind === 'closed') closeForMinutes(cx, micOn)
  return true
}
