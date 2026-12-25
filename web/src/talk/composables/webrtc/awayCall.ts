// A Talk that is lost while the page is not in front. A phone takes the network from a browser in the background, unless
// it records there, so whoever only listens loses the media connection some seconds after going to another app, and half a
// minute later the server gives the seat up. Nobody left on purpose: the page goes back into the Talk when it is in front.
import { t } from '../../../i18n'
import { pageHidden } from '../../../shared/lib/pageVisibility'
import { useSocketStore } from '../../../stores/socket'
import { useToastStore } from '../../../stores/toast'
import { myUserId } from '../../../stores/voice/state'
import type { Cx, RtcState } from './state'
import { talkOnAnotherDevice } from './takeover'

/** A page the phone had stopped learns only for some time after it came to the front what happened meanwhile. */
const JUST_BACK_MS = 10_000
/** How long the server gets to answer a page that is in front again; the socket may have to be opened anew. */
export const ANSWER_MS = 30_000
const POLL_MS = 100
/** The socket asks the server on its own when the page comes to the front, perhaps an instant before this module looks. */
const SAME_MOMENT_MS = 1000

export interface AwayCall {
  /** The Talk to go back into; `attempt` is the count of joins and leaves then: one more, and the member chose otherwise. */
  lost: { channelId: string, user: string | null, attempt: number } | null
  /** When the page came to the front; null once a call was brought back since, so that it is tried once. */
  frontAt: number | null
  /** Counts the waits for the server: only the newest one goes on. */
  turn: number
}

export const createAwayCall = (): AwayCall => ({ lost: null, frontAt: null, turn: 0 })

function away({ st }: Cx): boolean {
  const { frontAt } = st.awayCall
  return pageHidden.value || (frontAt !== null && Date.now() - frontAt < JUST_BACK_MS)
}

const mediaFailed = ({ pc }: RtcState) => pc?.connectionState === 'failed' || pc?.iceConnectionState === 'failed'

/** Waits until the server answered something sent since `from`: what it said before that is known here then, too. */
async function serverAnswered(from: number, over: () => boolean): Promise<boolean> {
  const { transport } = useSocketStore()
  for (const end = Date.now() + ANSWER_MS; !over() && Date.now() < end;) {
    const { isConnected, lastHeard } = transport()
    if (isConnected.value && lastHeard.wall >= from) return true
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
  return false
}

function goBack(cx: Cx, answered: boolean) {
  const { chat, st, hooks } = cx
  const { lost } = st.awayCall
  st.awayCall.lost = null
  if (!lost || st.joinAttempt !== lost.attempt || myUserId() !== lost.user) return
  // On another device the member may have gone on meanwhile, which a phone that slept learned only now.
  if (answered && talkOnAnotherDevice(cx)) return
  if (answered && chat.isVoiceChannel(lost.channelId)) hooks.joinAgain(lost.channelId)
  else useToastStore().info(t('voice.connectionLost'))
}

/** Brings the call back that was lost, or whose media connection failed, once it is known how things stand now. */
async function putRight(cx: Cx) {
  const { st, voice, hooks } = cx
  const turn = ++st.awayCall.turn
  const { reconnectCount } = useSocketStore()
  const over = () => pageHidden.value || turn !== st.awayCall.turn
  const answered = await serverAnswered((st.awayCall.frontAt ?? Date.now()) - SAME_MOMENT_MS, over)
  // Hidden again: the next time in front begins anew.
  if (over()) return
  st.awayCall.frontAt = null
  if (st.awayCall.lost) return goBack(cx, answered)
  // A socket that was opened anew takes the call along by itself.
  if (!answered || useSocketStore().reconnectCount !== reconnectCount) return
  if (voice.currentChannelId && mediaFailed(st)) hooks.reconnectCall()
}

/** The media connection failed: true when that is put right by itself and needs no word to the member. */
export function mediaFailedAway(cx: Cx): boolean {
  if (!away(cx)) return false
  if (!pageHidden.value) void putRight(cx)
  return true
}

/** The server gave my seat up, and the call has ended here: true when the page goes back by itself, or tells it when it is in front. */
export function callLostAway(cx: Cx, channelId: string): boolean {
  if (!away(cx)) return false
  cx.st.awayCall.lost = { channelId, user: myUserId(), attempt: cx.st.joinAttempt }
  if (!pageHidden.value) void putRight(cx)
  return true
}

/** The page is in front again. */
export function cameToFront(cx: Cx) {
  const { voice, st } = cx
  st.awayCall.frontAt = Date.now()
  if (st.awayCall.lost || (voice.currentChannelId && mediaFailed(st))) void putRight(cx)
}
