// Whether a guest would like to become a member, and who said yes. Asked only
// when somebody opens that guest's menu or card: there is no event for it.
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api, isApiError } from '../shared/lib/api'
import { decodeUser } from '../types/domain'
import { decodeGuestMembership, type GuestMembership } from '../types/rest'

export const useGuestMembershipStore = defineStore('guestMembership', () => {
  /** Only for members who may invite; the server refuses everybody else. */
  const known = ref<Record<string, GuestMembership>>({})
  /** When a guest came, for those who get no membership answer. */
  const came = ref<Record<string, string>>({})
  let generation = 0

  const userPath = (id: string) => `/api/guests/${encodeURIComponent(id)}/membership`

  async function lookUpCame(id: string, asked: number) {
    try {
      const user = await api(`/api/users/${encodeURIComponent(id)}`, { decode: decodeUser })
      if (asked === generation && user.is_guest && user.created_at) came.value[id] = user.created_at
    } catch {
      // The header then shows the name alone.
    }
  }

  async function look(id: string) {
    const asked = generation
    try {
      const data = await api(userPath(id), { decode: decodeGuestMembership })
      if (asked !== generation) return
      known.value[id] = data
      came.value[id] = data.came_at
    } catch (e) {
      if (asked !== generation || !isApiError(e) || (e.status !== 403 && e.status !== 404)) return
      delete known.value[id]
      await lookUpCame(id, asked)
    }
  }

  async function change(id: string, method: 'PUT' | 'DELETE') {
    try {
      await api(userPath(id), { method })
    } finally {
      await look(id)
    }
  }

  return {
    known,
    came,
    look,
    allow: (id: string) => change(id, 'PUT'),
    takeBack: (id: string) => change(id, 'DELETE'),
    asked: (id: string) => !!known.value[id]?.asked_at,
    reset: () => { generation++; known.value = {}; came.value = {} }
  }
})
