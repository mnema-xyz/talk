import type { Ref } from 'vue'
import { onBeforeUnmount, watch } from 'vue'
import { useAuthStore } from '../../stores/auth'
import { draftsSuspendedFor, getDraft, notePendingDraft, setDraft, type DraftReply } from '../lib/drafts'

const SAVE_DELAY_MS = 400

/**
 * Keeps a composer's text and reply target per slot (a channel or thread key):
 * the slot's draft is restored on first use and whenever the key changes, and
 * changes are saved shortly after typing stops. A null key keeps nothing, but
 * what is typed before the first slot is known (the page still loads its
 * channels) goes on in that slot, after the text that waits there.
 */
export function useDraftSlot(key: () => string | null, text: Ref<string>, reply: Ref<DraftReply | null>) {
  const auth = useAuthStore()
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: { uid: string; slot: string } | null = null
  // This composer, for the count of text that is typed and not written yet.
  const me = Symbol('composer')
  // Whose text was typed while there was no slot for it.
  let early: string | null = null

  function flush() {
    clearTimeout(timer)
    const target = pending
    pending = null
    notePendingDraft(me, false)
    // After sign-out nothing may be written back; after a session that ran out the text waits for the account's next sign-in.
    if (!target || (auth.user?.id !== target.uid && !draftsSuspendedFor(target.uid))) return
    const to = reply.value
    setDraft(target.uid, target.slot, { text: text.value, reply: to ? { id: to.id, display_name: to.display_name, username: to.username, ...(to.is_guest ? { is_guest: true } : {}) } : null })
  }

  function changed() {
    const uid = auth.user?.id
    const slot = key()
    if (!slot) early = uid ?? null
    if (!uid || !slot) return
    pending = { uid, slot }
    notePendingDraft(me, true)
    clearTimeout(timer)
    timer = setTimeout(flush, SAVE_DELAY_MS)
  }

  function load() {
    const uid = auth.user?.id
    const slot = key()
    const draft = uid && slot ? getDraft(uid, slot) : null
    const typed = slot && uid && early === uid ? text.value : ''
    early = null
    text.value = [draft?.text, typed].filter(Boolean).join('\n')
    reply.value = draft?.reply ?? null
    // The field may show the same as before, and it is new in this slot.
    if (typed) changed()
  }

  // Sync: the old slot is saved before the composer's state is replaced.
  watch(key, () => { flush(); load() }, { flush: 'sync' })
  watch([text, reply], changed, { flush: 'sync' })
  window.addEventListener('pagehide', flush)
  onBeforeUnmount(() => { window.removeEventListener('pagehide', flush); flush() })
  load()
}
