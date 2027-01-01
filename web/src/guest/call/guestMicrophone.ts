// What a guest does with the microphone: asked for before the Talk or during it, let go, muted.
import { computed, shallowRef } from 'vue'
import type { VoiceStore } from '../../stores/voice'
import type { visitorCall } from '../../talk/composables/visitorCall'
import { isInAppWithoutMic, type GuestMicState } from '../lib/guestCall'

type Engine = Pick<ReturnType<typeof visitorCall>, 'askMicrophone' | 'awaitsMicrophone' | 'changeMicrophone'>

const stop = (stream: MediaStream | null) => stream?.getTracks().forEach(track => track.stop())

/** `before`: how this tab had its sound in this Talk a moment ago, null when it was not in it. */
export function guestMicrophone(voice: VoiceStore, engine: Engine, before: { muted: boolean, deafened: boolean } | null) {
  const choice = shallowRef<GuestMicState>('idle')
  // Asked for and not on the call yet.
  const offered = shallowRef<MediaStream | null>(null)
  let request = 0

  /** Listening only is muted for the others too. */
  function goQuiet(next: GuestMicState) {
    request++
    stop(offered.value)
    offered.value = null
    voice.isMuted = true
    // 'idle' is the Talk being let go; anything else is the guest's own answer, which stays.
    if (next !== 'idle') voice.mutedByCall = false
    choice.value = next
  }

  const state = computed<GuestMicState>(() => {
    if (voice.localAudioStream || offered.value) return 'granted'
    // Given and on its way after a reload: it is muted and unmuted as if it were there.
    return choice.value === 'granted' && !engine.awaitsMicrophone() ? 'listen_only' : choice.value
  })

  async function ask(): Promise<GuestMicState> {
    if (isInAppWithoutMic(navigator)) {
      goQuiet('in_app_blocked')
      return 'in_app_blocked'
    }
    const mine = ++request
    choice.value = 'prompting'
    // The browser may answer after the guest gave up asking or left: that microphone must not stay open.
    const stream = await engine.askMicrophone(() => mine === request).catch(() => null)
    if (mine !== request) {
      stop(stream)
      return state.value
    }
    if (!stream) {
      goQuiet('denied')
      return 'denied'
    }
    offered.value = stream
    choice.value = 'granted'
    voice.isMuted = false
    voice.isDeafened = false
    if (voice.currentChannelId) {
      await engine.changeMicrophone(stream)
      offered.value = null
    }
    return 'granted'
  }

  return {
    state,
    muted: computed(() => voice.isMuted || state.value !== 'granted'),
    ask,
    /** A page that loaded again goes on as it was, without a question; who was muted stays without a microphone until they ask for it. */
    detect(): GuestMicState {
      if (before) {
        if (before.muted || before.deafened) goQuiet('listen_only')
        else choice.value = 'granted'
      } else if (isInAppWithoutMic(navigator)) choice.value = 'in_app_blocked'
      return choice.value
    },
    listenOnly() {
      goQuiet('listen_only')
      void engine.changeMicrophone(null)
    },
    /** For the join: the one the guest gave, null without one, undefined when the join has to open it again. */
    async handTo(join: (microphone?: MediaStream | null) => Promise<void>) {
      const given = offered.value
      await join(given ?? (choice.value === 'granted' ? undefined : null))
      if (offered.value === given) offered.value = null
    },
    release: () => goQuiet('idle')
  }
}
