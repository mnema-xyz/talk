import { computed, ref, watch } from 'vue'
import { useVoiceStore } from '../../stores/voice'
import { useAuthStore } from '../../stores/auth'
import { t } from '../../i18n'
import { useServerClock } from '../../shared/lib/clock'
import { useMediaNow } from './useUnreadableMembers'
import { cutOff, noticeDue, SPEAK_GAP_MS, unreadableState, type UnreadableState } from '../lib/unreadable'

/**
 * What the Talk says as a whole about the members it cannot hear: the notice
 * that offers to join again (only to somebody who cannot hear most of the
 * others), and one sentence for screen readers.
 */
export function useUnreadableNotice() {
  const voice = useVoiceStore()
  const auth = useAuthStore()
  const at = useMediaNow()
  const said = ref<Record<string, UnreadableState>>({})
  useServerClock(() => Object.keys(voice.unreadableSince).length > 0 || Object.keys(said.value).length > 0)

  const room = computed(() => voice.channelUsers[voice.currentChannelId ?? ''] ?? {})
  const nameOf = (id: string) => room.value[id]?.display_name || room.value[id]?.username || ''
  // Only members who are still listed in the Talk.
  const flagged = computed(() => Object.keys(voice.unreadableSince).filter(id => id in room.value && id !== auth.user?.id))
  const states = computed(() => Object.fromEntries(flagged.value.flatMap((id) => {
    const state = unreadableState(voice.unreadableSince[id], at.value)
    return state ? [[id, state]] : []
  })) as Record<string, UnreadableState>)

  // Who counts as sending sound: everybody listed who is not muted, and whoever the call hears garbage from.
  const senders = computed(() => new Set([
    ...Object.keys(room.value).filter(id => id !== auth.user?.id && !voice.muteStateOf(id).muted),
    ...flagged.value,
  ]).size)
  const due = computed(() => flagged.value.filter(id => noticeDue(voice.unreadableSince[id], at.value)))
  const asked = computed(() => (cutOff(due.value.length, senders.value) ? due.value : []))
  const shown = computed(() => asked.value.filter(id => !voice.unreadableHandled[id]?.closed))
  const canRejoin = computed(() => shown.value.some(id => !voice.unreadableHandled[id]?.tried))
  const names = computed(() => shown.value.map(nameOf).filter(Boolean))

  // One change per member in SPEAK_GAP_MS at most; a flicker in between is not said.
  const changedAt = new Map<string, number>()
  watch([states, at], ([current, time]) => {
    const next = { ...said.value }
    let dirty = false
    for (const id of new Set([...Object.keys(current), ...Object.keys(next)])) {
      const want = current[id]
      if (want === next[id]) continue
      const last = changedAt.get(id)
      if (last !== undefined && time - last < SPEAK_GAP_MS) continue
      changedAt.set(id, time)
      if (want) next[id] = want
      else delete next[id]
      dirty = true
    }
    if (dirty) said.value = next
  }, { immediate: true })

  const spoken = computed(() => {
    const of = (state: UnreadableState) => Object.keys(said.value).filter(id => said.value[id] === state).map(nameOf).filter(Boolean).join(', ')
    const sentences = [
      of('rebuilding') && t('talk.unreadableSpokenRebuilding', { names: of('rebuilding') }),
      of('lost') && t('talk.unreadableSpokenLost', { names: of('lost') }),
    ]
    return sentences.filter(Boolean).join(' ')
  })

  function close() { voice.handleUnreadable(shown.value, { closed: true }) }
  return { shown, names, canRejoin, spoken, close }
}
