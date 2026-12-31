import type { ChatRound, RoundCreateRequest } from '../../chat/lib/roundTypes'
import { decodeMessage } from '../../types/domain'
import { decodeChatRound, isChatMessage } from '../../types/rest'
import { arrayDecoder } from '../../types/validation'
import { api, isApiError } from '../../shared/lib/api'
import { encodeShortcodes } from '../../shared/lib/customEmoji'
import { useEmojiStore } from '../emoji'
import { assertCommunity, type Cx } from './state'
import { applyToMessage, insertMessage } from './messageWindow'

/** How long one request about a round may take: then its button works again. */
const REQUEST_MS = 15_000
const decodeMessages = arrayDecoder('messages', isChatMessage)

/** Requests on their way whose answer a round_update has overtaken since they started. */
const inFlight = new Set<{ messageId: string; overtaken: boolean }>()

function setRound(cx: Cx, messageId: string, round: ChatRound) {
  applyToMessage(cx, messageId, m => { m.round = round })
  // One that waits for the window to reach the newest end is to be right when it joins.
  const held = cx.cs.pendingLive.find(m => m.id === messageId)
  if (held) held.round = round
}

/** The round of a message as the server last told the channel. */
export function applyRound(cx: Cx, messageId: string, round: ChatRound) {
  for (const request of inFlight) if (request.messageId === messageId) request.overtaken = true
  setRound(cx, messageId, round)
}

/**
 * Asks for the round of a message and shows the answer, unless a round_update
 * came meanwhile: those arrive in the order things happened, and the change of
 * this very request is told as one, so the last of them is never older.
 */
async function request(cx: Cx, messageId: string, ask: () => Promise<ChatRound | undefined>) {
  const community = cx.cs.communityGeneration
  const mine = { messageId, overtaken: false }
  inFlight.add(mine)
  try {
    const round = await ask()
    assertCommunity(cx, community)
    if (round && !mine.overtaken) setRound(cx, messageId, round)
  } finally {
    inFlight.delete(mine)
  }
}

/** Reads the card anew: what is on screen may be older than the server's no, or than a lost connection. */
export function reloadRound(cx: Cx, channelId: string, messageId: string): Promise<void> {
  return request(cx, messageId, async () => {
    const query = new URLSearchParams({ around: messageId, limit: '1' })
    const page = await api(`/api/channels/${channelId}/messages?${query}`, { decode: decodeMessages, signal: AbortSignal.timeout(REQUEST_MS) })
    const message = page.find(m => m.id === messageId)
    // Who asked was erased, and the round with them: what is left is their emptied message.
    if (message && !message.round) applyToMessage(cx, messageId, m => { delete m.round; Object.assign(m, message) })
    return message?.round
  })
}

async function change(cx: Cx, channelId: string, messageId: string, what: 'answer' | 'go' | 'cancel', json?: { in: boolean }) {
  const path = `/api/channels/${channelId}/messages/${messageId}/round/${what}`
  try {
    await request(cx, messageId, () => api(path, { method: json ? 'PUT' : 'POST', ...(json ? { json } : {}), decode: decodeChatRound, signal: AbortSignal.timeout(REQUEST_MS) }))
  } catch (error) {
    // Refused: what the card showed was older than the server's no, so it is read anew. The caller says why.
    if (isApiError(error) && error.status > 0) void reloadRound(cx, channelId, messageId).catch(() => undefined)
    throw error
  }
}

/** Says yes to the round of a message, or takes the yes back. */
export function answerRound(cx: Cx, channelId: string, messageId: string, yes: boolean) {
  return change(cx, channelId, messageId, 'answer', { in: yes })
}

/** Goes ahead with those who are in (only who asked). */
export function goAheadWithRound(cx: Cx, channelId: string, messageId: string) {
  return change(cx, channelId, messageId, 'go')
}

/** Calls the round off for good (only who asked). */
export function callOffRound(cx: Cx, channelId: string, messageId: string) {
  return change(cx, channelId, messageId, 'cancel')
}

/** Asks a round in the channel; the WebSocket echo is de-duplicated by insertMessage. */
export async function askRound(cx: Cx, channelId: string, body: RoundCreateRequest) {
  const community = cx.cs.communityGeneration
  // The question is message text: a typed :name: becomes the emoji, like in any message.
  const json = { ...body, text: encodeShortcodes(body.text, useEmojiStore().byName) }
  const msg = await api(`/api/channels/${channelId}/rounds`, { method: 'POST', json, decode: decodeMessage, signal: AbortSignal.timeout(REQUEST_MS) })
  assertCommunity(cx, community)
  insertMessage(cx, msg)
  return msg
}

/**
 * After a reconnect: reads the open rounds on screen that `refreshed` (the
 * reload of the newest messages, if the channel gets one) did not bring. There
 * are at most ten open ones in a channel.
 */
export async function refreshRounds(cx: Cx, refreshed: Promise<unknown> | undefined) {
  const { cs } = cx
  const open = () => cs.messages.value.filter(m => m.round?.state === 'open')
  const before = new Map(open().map(m => [m.id, m.round]))
  await refreshed
  const stale = open().filter(m => m.round === before.get(m.id))
  await Promise.all(stale.map(m => reloadRound(cx, m.channel_id, m.id).catch(() => undefined)))
}

/** What the chat store offers about rounds. */
export function roundActions(cx: Cx) {
  const bind = <A extends unknown[], R>(fn: (cx: Cx, ...args: A) => R) => (...args: A): R => fn(cx, ...args)
  return {
    askRound: bind(askRound),
    answerRound: bind(answerRound),
    goAheadWithRound: bind(goAheadWithRound),
    callOffRound: bind(callOffRound)
  }
}
