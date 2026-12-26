// Guest message feed and mutations through /api/guest/messages, reconciled
// with live events from the GuestLiveClient seam.
import { computed, ref, shallowRef, type Ref } from 'vue'
import type { GuestMe, GuestchatMessage, GuestchatReaction } from '../../types/rest'
import { GuestApiError, type GuestApi } from '../lib/guestApi'
import type { GuestLiveClient, GuestLiveEvent } from '../lib/guestLive'
import { createNonce } from '../lib/guestText'
import { t } from '../lib/guestI18n'

const PAGE_SIZE = 50
const TYPING_TTL_MS = 4000
const TYPING_THROTTLE_MS = 3000

export interface UseGuestMessagesOptions {
  api: GuestApi
  live: GuestLiveClient
  me: Readonly<Ref<GuestMe | null>>
  resolveName?: (userId: string) => string
}

interface MessagesCtx {
  api: GuestApi
  live: GuestLiveClient
  me: Readonly<Ref<GuestMe | null>>
  resolveName?: (userId: string) => string
  messages: Ref<GuestchatMessage[]>
  loading: Ref<boolean>
  loadingOlder: Ref<boolean>
  hasMore: Ref<boolean>
  sending: Ref<boolean>
  error: Ref<string>
  replyTo: Ref<GuestchatMessage | null>
  locked: Ref<boolean>
  typingNames: Ref<Record<string, string>>
  typingTimers: Map<string, ReturnType<typeof setTimeout>>
  lastTypingSent: number
  pendingNonce: string | null
  pendingText: string
}

function upsertMessage(list: GuestchatMessage[], next: GuestchatMessage): GuestchatMessage[] {
  const idx = list.findIndex(m => m.id === next.id)
  if (idx < 0) return [...list, next]
  const copy = [...list]
  copy[idx] = next
  return copy
}

function noteFailure(ctx: MessagesCtx, err: unknown, fallbackKey: string): void {
  if (err instanceof GuestApiError) {
    if (err.status === 403 && err.rawMessage === 'this post is locked') ctx.locked.value = true
    ctx.error.value = err.message
    return
  }
  ctx.error.value = t(fallbackKey)
}

function applyReactions(ctx: MessagesCtx, messageId: string, reactions: GuestchatReaction[]): void {
  const idx = ctx.messages.value.findIndex(m => m.id === messageId)
  if (idx < 0) return
  const copy = [...ctx.messages.value]
  copy[idx] = { ...copy[idx]!, reactions }
  ctx.messages.value = copy
}

async function loadInitialMessages(ctx: MessagesCtx): Promise<void> {
  ctx.loading.value = true
  ctx.error.value = ''
  try {
    const list = await ctx.api.listMessages({ limit: PAGE_SIZE })
    ctx.messages.value = list
    ctx.hasMore.value = list.length >= PAGE_SIZE
  } catch (err) {
    noteFailure(ctx, err, 'guest.errors.loadFailed')
  } finally {
    ctx.loading.value = false
  }
}

async function loadOlderMessages(ctx: MessagesCtx): Promise<void> {
  const oldest = ctx.messages.value[0]
  if (!oldest || ctx.loadingOlder.value || !ctx.hasMore.value) return
  ctx.loadingOlder.value = true
  ctx.error.value = ''
  try {
    const older = await ctx.api.listMessages({ before: oldest.id, limit: PAGE_SIZE })
    const seen = new Set(ctx.messages.value.map(m => m.id))
    ctx.messages.value = [...older.filter(m => !seen.has(m.id)), ...ctx.messages.value]
    ctx.hasMore.value = older.length >= PAGE_SIZE
  } catch (err) {
    noteFailure(ctx, err, 'guest.errors.loadFailed')
  } finally {
    ctx.loadingOlder.value = false
  }
}

async function sendMessage(ctx: MessagesCtx, canWrite: boolean, rawText: string): Promise<boolean> {
  const text = rawText.trim()
  if (!text || ctx.sending.value || !canWrite) return false
  ctx.sending.value = true
  ctx.error.value = ''
  if (!ctx.pendingNonce || ctx.pendingText !== text) {
    ctx.pendingNonce = createNonce()
    ctx.pendingText = text
  }
  try {
    const created = await ctx.api.postMessage(text, {
      ...(ctx.replyTo.value ? { replyToId: ctx.replyTo.value.id } : {}),
      nonce: ctx.pendingNonce
    })
    ctx.messages.value = upsertMessage(ctx.messages.value, created)
    ctx.replyTo.value = null
    ctx.pendingNonce = null
    ctx.pendingText = ''
    return true
  } catch (err) {
    noteFailure(ctx, err, 'guest.errors.messageFailed')
    return false
  } finally {
    ctx.sending.value = false
  }
}

async function editMessage(ctx: MessagesCtx, canWrite: boolean, id: string, rawText: string): Promise<boolean> {
  const text = rawText.trim()
  if (!text || !canWrite) return false
  ctx.error.value = ''
  try {
    ctx.messages.value = upsertMessage(ctx.messages.value, await ctx.api.editMessage(id, text))
    return true
  } catch (err) {
    noteFailure(ctx, err, 'guest.errors.editFailed')
    return false
  }
}

async function removeMessage(ctx: MessagesCtx, id: string): Promise<boolean> {
  ctx.error.value = ''
  try {
    await ctx.api.deleteMessage(id)
    ctx.messages.value = ctx.messages.value.filter(m => m.id !== id)
    if (ctx.replyTo.value?.id === id) ctx.replyTo.value = null
    return true
  } catch (err) {
    noteFailure(ctx, err, 'guest.errors.deleteFailed')
    return false
  }
}

async function reactToMessage(ctx: MessagesCtx, canReact: boolean, id: string, emoji: string): Promise<void> {
  if (!canReact) return
  ctx.error.value = ''
  try {
    const res = await ctx.api.toggleReaction(id, emoji)
    applyReactions(ctx, res.message_id, res.reactions)
  } catch (err) {
    noteFailure(ctx, err, 'guest.errors.reactFailed')
  }
}

function clearMessages(ctx: MessagesCtx): void {
  ctx.messages.value = []
  ctx.hasMore.value = false
  ctx.replyTo.value = null
  ctx.error.value = ''
  for (const timer of ctx.typingTimers.values()) clearTimeout(timer)
  ctx.typingTimers.clear()
  ctx.typingNames.value = {}
}

function recordTyping(ctx: MessagesCtx, userId: string, displayName: string): void {
  if (userId === ctx.me.value?.id) return
  const resolved = displayName || ctx.resolveName?.(userId) || ctx.messages.value.find(m => m.author.id === userId)?.author.name || ''
  if (!resolved) return
  clearTimeout(ctx.typingTimers.get(userId))
  ctx.typingNames.value = { ...ctx.typingNames.value, [userId]: resolved }
  ctx.typingTimers.set(userId, setTimeout(() => {
    const copy = { ...ctx.typingNames.value }
    delete copy[userId]
    ctx.typingNames.value = copy
    ctx.typingTimers.delete(userId)
  }, TYPING_TTL_MS))
}

function handleLiveMessageEvent(ctx: MessagesCtx, ev: GuestLiveEvent): void {
  if (ev.type === 'guest_message_create' || ev.type === 'guest_message_update') {
    ctx.messages.value = upsertMessage(ctx.messages.value, ev.payload)
  } else if (ev.type === 'guest_message_delete') {
    ctx.messages.value = ctx.messages.value.filter(m => m.id !== ev.payload.id)
    if (ctx.replyTo.value?.id === ev.payload.id) ctx.replyTo.value = null
  } else if (ev.type === 'guest_message_reaction') {
    applyReactions(ctx, ev.payload.message_id, ev.payload.reactions)
  } else if (ev.type === 'typing') {
    recordTyping(ctx, ev.payload.userId, ev.payload.displayName)
  } else if (ev.type === 'reconnected' && ctx.me.value?.place.scope !== 'talk') {
    void loadInitialMessages(ctx)
  }
}

export function useGuestMessages({ api, live, me, resolveName }: UseGuestMessagesOptions) {
  const ctx: MessagesCtx = {
    api, live, me, ...(resolveName ? { resolveName } : {}),
    messages: ref<GuestchatMessage[]>([]),
    loading: shallowRef(false),
    loadingOlder: shallowRef(false),
    hasMore: shallowRef(false),
    sending: shallowRef(false),
    error: shallowRef(''),
    replyTo: shallowRef<GuestchatMessage | null>(null),
    locked: shallowRef(false),
    typingNames: ref<Record<string, string>>({}),
    typingTimers: new Map(),
    lastTypingSent: 0,
    pendingNonce: null,
    pendingText: ''
  }

  const canWrite = computed(() => !!me.value?.can_write && !ctx.locked.value)
  const canReact = computed(() => !!me.value?.can_react && !ctx.locked.value)
  const typingList = computed(() => Object.values(ctx.typingNames.value))
  const unsub = live.onEvent(ev => handleLiveMessageEvent(ctx, ev))

  function notifyTyping(): void {
    if (!canWrite.value || me.value?.place.scope === 'post') return
    const now = Date.now()
    if (now - ctx.lastTypingSent < TYPING_THROTTLE_MS) return
    ctx.lastTypingSent = now
    live.sendTyping()
  }

  return {
    messages: ctx.messages,
    loading: ctx.loading,
    loadingOlder: ctx.loadingOlder,
    hasMore: ctx.hasMore,
    sending: ctx.sending,
    error: ctx.error,
    replyTo: ctx.replyTo,
    locked: ctx.locked,
    canWrite,
    canReact,
    typingList,
    loadInitial: () => loadInitialMessages(ctx),
    loadOlder: () => loadOlderMessages(ctx),
    clear: () => clearMessages(ctx),
    send: (text: string) => sendMessage(ctx, canWrite.value, text),
    edit: (id: string, text: string) => editMessage(ctx, canWrite.value, id, text),
    remove: (id: string) => removeMessage(ctx, id),
    toggleReaction: (id: string, emoji: string) => reactToMessage(ctx, canReact.value, id, emoji),
    notifyTyping,
    dispose: () => {
      unsub()
      for (const timer of ctx.typingTimers.values()) clearTimeout(timer)
      ctx.typingTimers.clear()
    }
  }
}
