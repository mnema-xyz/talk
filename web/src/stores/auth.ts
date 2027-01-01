import { defineStore } from 'pinia'
import { ref, computed, type Ref } from 'vue'
import { api, refuseWrites } from '../shared/lib/api'
import { otherAccountSignedIn } from '../chat/lib/drafts'
import { t } from '../i18n'
import { decodeUser, type User } from '../types/domain'
import { createSessionCore } from './auth/session'
import { createAccountLocale } from './auth/locale'
import { createAuthActions } from './auth/credentials'

const SAYS_WHO = /^\/api\/auth\/(login|register|logout)(\/|$)/

/**
 * The one place where the page learns that it belongs to another account now: whatever it writes would count as theirs.
 * Signing in, registering and signing out stay open: they say who they are themselves.
 */
function guardWrites(user: Ref<User | null>) {
  refuseWrites(path => !SAYS_WHO.test(path) && otherAccountSignedIn(user.value?.id) ? t('chat.signedOutHere') : null)
}

// The session is an HttpOnly cookie set by the server; this store only keeps
// the current user. Nothing secret is ever stored in localStorage.
export const useAuthStore = defineStore('auth', () => {
  const user = ref<User | null>(null)
  const isAuthenticated = computed(() => !!user.value)
  const isAdmin = computed(() => user.value?.role === 'admin')

  const core = createSessionCore(user)
  guardWrites(user)
  const { applyAccountLocale, changeLocale } = createAccountLocale(core, user)
  const actions = createAuthActions({ core, user, applyAccountLocale })

  // Remove the token kept by earlier versions of the app.
  try {
    localStorage.removeItem('mnema_token')
  } catch { /* storage unavailable */ }

  async function uploadAvatar(file: File) {
    const session = core.sessionSnapshot()
    const form = new FormData()
    form.append('avatar', file)
    const currentUser = await api('/api/users/me/avatar', { method: 'POST', form, decode: decodeUser })
    if (core.isCurrentSession(session) && currentUser.id === session.userId) user.value = currentUser
    return currentUser
  }

  async function removeAvatar() {
    const session = core.sessionSnapshot()
    const currentUser = await api('/api/users/me/avatar', { method: 'DELETE', decode: decodeUser })
    if (core.isCurrentSession(session) && currentUser.id === session.userId) user.value = currentUser
    return currentUser
  }

  async function uploadBanner(file: File) {
    const session = core.sessionSnapshot()
    const form = new FormData()
    form.append('banner', file)
    const currentUser = await api('/api/users/me/banner', { method: 'PUT', form, decode: decodeUser })
    if (core.isCurrentSession(session) && currentUser.id === session.userId) user.value = currentUser
    return currentUser
  }

  async function removeBanner() {
    const session = core.sessionSnapshot()
    const currentUser = await api('/api/users/me/banner', { method: 'DELETE', decode: decodeUser })
    if (core.isCurrentSession(session) && currentUser.id === session.userId) user.value = currentUser
    return currentUser
  }

  async function updateProfile({ displayName, bio }: { displayName: string; bio: string }) {
    const session = core.sessionSnapshot()
    const currentUser = await api('/api/users/me/profile', {
      method: 'PUT',
      decode: decodeUser,
      json: { display_name: displayName, bio }
    })
    if (core.isCurrentSession(session) && currentUser.id === session.userId) user.value = currentUser
    return currentUser
  }

  return {
    user,
    isAuthenticated,
    isAdmin,
    account: core.account,
    newSessions: core.newSessions,
    checkAuth: actions.checkAuth,
    changeLocale,
    login: actions.login,
    secondStep: actions.secondStep,
    register: actions.register,
    uploadAvatar,
    removeAvatar,
    uploadBanner,
    removeBanner,
    updateProfile,
    changePassword: actions.changePassword,
    logout: actions.logout,
    resetLocalSession: actions.resetLocalSession
  }
})
