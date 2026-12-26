import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../shared/lib/api'
import { decodeSysnoticeList, type SysnoticeList, type SysnoticeNotice } from '../types/rest'
import { useServerFeaturesStore } from './serverFeatures'

/** How long one request may take; what is shown stays, and the next event or reconnect asks again. */
const REQUEST_MS = 10000

// What the server itself told this member (GET /api/me/system-notices), for
// example that the Owner looked at the activity totals they hide. Only the
// server writes these, so there is nothing here to send, edit or delete: the
// member reads them and marks them as read.
export const useSystemNoticesStore = defineStore('systemNotices', () => {
  const features = useServerFeaturesStore()
  const items = ref<SysnoticeNotice[]>([])
  const unread = ref(0)
  let seq = 0

  async function request(ask: () => Promise<SysnoticeList>) {
    const mine = ++seq
    const list = await ask()
    if (mine !== seq) return
    items.value = list.items
    unread.value = list.unread
  }

  async function load() {
    // The server may have been restarting when the app asked what it can do: a notice must not wait for the next reconnect.
    if (!features.loaded && !await features.ensureLoaded()) return
    if (!features.systemNotices) return
    try {
      await request(() => api('/api/me/system-notices', { decode: decodeSysnoticeList, signal: AbortSignal.timeout(REQUEST_MS) }))
    } catch (error) {
      console.warn('Failed to read the system notices:', error)
    }
  }

  /** Marks what is listed as read; a notice that arrives meanwhile stays unread. */
  async function markRead() {
    const newest = items.value[0]
    if (!newest || unread.value === 0) return
    try {
      await request(() => api('/api/me/system-notices/read', { method: 'POST', json: { until: newest.last_at }, decode: decodeSysnoticeList, signal: AbortSignal.timeout(REQUEST_MS) }))
    } catch (error) {
      console.warn('Failed to mark the system notices as read:', error)
    }
  }

  function reset() {
    ++seq
    items.value = []
    unread.value = 0
  }

  return { items, unread, load, markRead, reset }
})
