// A guest in a Talk: the members' call (talk/composables/visitorCall) on the guest's own socket. Loaded when somebody
// hops into a Talk; the door knows only the two small interfaces it fills (lib/guestLive, lib/guestCall).
import { createPinia, setActivePinia } from 'pinia'
import { computed, effectScope, reactive, watch } from 'vue'
import { deCall, enCall } from 'virtual:guest-call-locales'
import { registerMessages, setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { renewSocket, sendSocketEvent } from '../../stores/socket'
import { useToastStore } from '../../stores/toast'
import { useVoiceStore } from '../../stores/voice'
import { CALL_HANDLERS, noteServerLayers, type CallEventCx } from '../../stores/voice/callEvents'
import { callBefore, visitorCall, type CallChat } from '../../talk/composables/visitorCall'
import { decodeServerEvent } from '../../types/events'
import type { GuestMe } from '../../types/rest'
import type { GuestCallClient, GuestCallSnapshot } from '../lib/guestCall'
import { guestLocale } from '../lib/guestI18n'
import { parseGuestWsFrame, type GuestLiveEvent, type GuestTalkLive } from '../lib/guestLive'
import { createGuestSocket, VISIT_OVER, type GuestSocket } from './guestSocket'
import { guestMicrophone } from './guestMicrophone'

registerMessages('de', deCall)
registerMessages('en', enCall)

/** How long an error of the call stays. A guest has no button that closes it. */
const NOTICE_MS = 10_000

export interface GuestTalk { live: GuestTalkLive; call: GuestCallClient }

function signIn(me: GuestMe) {
  // A visit has stores of its own: nothing of the one before is left in them.
  setActivePinia(createPinia())
  useAuthStore().user = {
    id: me.id, username: '', display_name: me.name, avatar_url: '', bio: '', status_text: '', locale: guestLocale.value, role: 'user', is_guest: true, created_at: me.entered_at
  }
}

// A guest has this one Talk, and it is open already.
const nothingToDo = async () => {}

/** The part of the chat store a call needs, for the one Talk of a guest. */
function talkOnly(me: GuestMe, socket: GuestSocket, target: CallEventCx['cs']): CallChat {
  return reactive({
    isConnected: socket.state.isConnected,
    reconnectCount: socket.state.reconnectCount,
    renewConnection: () => renewSocket(socket.state),
    sendWSEvent: (type, payload) => sendSocketEvent(socket.state, type, payload),
    setWebRTCHandlers: handlers => { target.webrtc = handlers },
    allChannels: [],
    isVoiceChannel: id => id === me.channel_id,
    fetchChannels: nothingToDo,
    selectChannel: nothingToDo
  } satisfies Omit<CallChat, 'isConnected' | 'reconnectCount'> & Record<'isConnected' | 'reconnectCount', unknown>) as unknown as CallChat
}

/** What an event of the server does to the call, exactly as on a member's page. */
function passToCall(cx: CallEventCx, data: string) {
  try {
    const event = decodeServerEvent(JSON.parse(data))
    if (event?.type === 'server_info') noteServerLayers(cx.voiceStore, event.payload)
    if (!event || !Object.hasOwn(CALL_HANDLERS, event.type)) return
    const handler = CALL_HANDLERS[event.type as keyof typeof CALL_HANDLERS] as (cx: CallEventCx, payload: unknown) => void
    handler(cx, event.payload)
  } catch (err) {
    console.error('WS parse error:', err)
  }
}

/** What the call says about itself: its newest notice. Errors go by themselves after a while. */
function callNotice() {
  const toasts = useToastStore()
  watch(() => toasts.toasts, now => {
    for (const { id, type, stays } of now) if (type === 'error' && !stays) setTimeout(() => toasts.dismiss(id), NOTICE_MS)
  })
  return {
    text: computed(() => toasts.toasts.at(-1)?.text ?? ''),
    clear: () => { for (const { id } of toasts.toasts) toasts.dismiss(id) }
  }
}

async function standsOrTell(checkVisit: () => Promise<boolean | null>, emit: (ev: GuestLiveEvent) => void) {
  const stands = await checkVisit()
  if (stands === false) emit(VISIT_OVER)
  return stands
}

export function openGuestTalk(me: GuestMe, checkVisit: () => Promise<boolean | null>): GuestTalk {
  const before = callBefore(me.id, me.channel_id)
  signIn(me)
  const scope = effectScope(true)
  return scope.run(() => {
    const voice = useVoiceStore()
    const listeners = new Set<(ev: GuestLiveEvent) => void>()
    const emit = (ev: GuestLiveEvent) => { for (const fn of [...listeners]) fn(ev) }
    const target: CallEventCx['cs'] = { webrtc: null, socket: undefined as never }
    const cx: CallEventCx = { voiceStore: voice, cs: target }
    const notice = callNotice()
    // True while the page or the server ends the call: then the page knows.
    let known = false
    const knowing = (run: () => void) => { known = true; try { run() } finally { known = false } }

    const socket = createGuestSocket(me, {
      checkVisit: () => standsOrTell(checkVisit, emit),
      message(data) {
        const ev = parseGuestWsFrame(data, me.channel_id)
        knowing(() => passToCall(cx, data))
        // The page has its own words for these.
        if (ev?.type === 'voice_kicked') notice.clear()
        if (ev) emit(ev)
      },
      dropped: code => { target.webrtc?.onDropped(code) },
      inCall: () => voice.currentChannelId !== null
    })
    target.socket = socket.state
    const engine = visitorCall(talkOnly(me, socket, target), me.channel_id)
    const mic = guestMicrophone(voice, engine, before)

    const lostSeat = () => emit({ type: 'voice_kicked', payload: { reason: 'media_unavailable' } })
    watch(guestLocale, setLocale, { immediate: true })
    watch(socket.state.reconnectCount, () => engine.rejoinAfterReconnect())
    // The call gave up by itself, for example because no keys could be made.
    watch(() => voice.currentChannelId, now => { if (!now && !known) lostSeat() }, { flush: 'sync' })

    const snapshot = computed<GuestCallSnapshot>(() => ({
      micState: mic.state.value, muted: mic.muted.value, deafened: voice.isDeafened,
      notice: notice.text.value, soundBlocked: voice.audioBlocked && voice.isConnected
    }))

    let visit = 0
    async function joinTalk() {
      // The call comes back by itself after a drop; a second join would be a second seat.
      if (voice.currentChannelId) return
      const mine = ++visit
      await mic.handTo(engine.join)
      if (mine === visit && !voice.currentChannelId) lostSeat()
    }
    function leaveTalk() {
      visit++
      knowing(engine.leave)
    }

    return {
      live: {
        connect: socket.open,
        disconnect() { leaveTalk(); socket.close(); scope.stop() },
        joinTalk: () => { void joinTalk() },
        leaveTalk,
        sendTyping: () => sendSocketEvent(socket.state, 'typing', { channel_id: me.channel_id }),
        onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
        onStatus: socket.onStatus
      },
      call: {
        get state() { return snapshot.value },
        subscribe: fn => watch(snapshot, fn, { flush: 'sync' }),
        detectEnvironment: mic.detect,
        requestMicrophone: mic.ask,
        chooseListenOnly: mic.listenOnly,
        toggleMute: () => { if (mic.state.value === 'granted') voice.toggleMute() },
        toggleDeafen: () => voice.toggleDeafen(),
        resumeSound: engine.resumeSound,
        leave() { mic.release(); leaveTalk() }
      }
    }
  }) as GuestTalk
}

export { handOver } from '../../talk/composables/visitorCall'
