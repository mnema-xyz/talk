// From guest to member: ask once per visit, wait until a member allows it, choose a username and a password. The
// visit, and the Talk with it, goes on until the account is there.
import { shallowRef, watch, type Ref } from 'vue'
import type { GuestMe } from '../../types/rest'
import { within } from '../../shared/lib/within'
import { GuestApiError, type GuestApi } from '../lib/guestApi'
import { signupProblem } from '../lib/guestRules'
import { t } from '../lib/guestI18n'

/** No event tells a guest that somebody allows it, or takes it back. */
export const LOOK_EVERY_MS = 10_000
const ANSWER_WAIT_MS = 15_000

export type MembershipStep = 'visit' | 'form' | 'done'

export interface UseGuestMembershipOptions {
  api: Pick<GuestApi, 'getMe' | 'askMembership' | 'signUp'>
  me: Ref<GuestMe | null>
  /** The account is there. */
  onMember: () => void
}

interface Question {
  api: Pick<GuestApi, 'askMembership'>
  asking: Ref<boolean>
  error: Ref<string>
  note: (membership: GuestMe['membership']) => void
}

async function askOnce({ api, asking, error, note }: Question): Promise<void> {
  asking.value = true
  error.value = ''
  try {
    const answer = await within(api.askMembership().then(() => 'asked' as const), ANSWER_WAIT_MS, 'late' as const)
    if (answer === 'late') error.value = t('guest.member.errors.askFailed')
    else note('asked')
  } catch (err) {
    // 409: asked in another tab of this visit.
    if (err instanceof GuestApiError && err.status === 409) note('asked')
    else error.value = t('guest.member.errors.askFailed')
  } finally {
    asking.value = false
  }
}

export function useGuestMembership({ api, me, onMember }: UseGuestMembershipOptions) {
  const step = shallowRef<MembershipStep>('visit')
  const asking = shallowRef(false)
  const saving = shallowRef(false)
  const later = shallowRef(false)
  const error = shallowRef('')
  let timer: ReturnType<typeof setInterval> | undefined

  function note(membership: GuestMe['membership']) {
    if (me.value && me.value.membership !== membership) me.value = { ...me.value, membership }
  }

  async function look() {
    const id = me.value?.id
    const now = await api.getMe().catch(() => null)
    if (!now || !id || me.value?.id !== id) return
    note(now.membership)
    // Taken back, or the member who allowed it may not any more: the form leads nowhere.
    if (now.membership !== 'allowed' && step.value === 'form' && !saving.value) step.value = 'visit'
  }

  const stopLooking = watch(() => me.value?.membership ?? 'none', membership => {
    clearInterval(timer)
    if (membership !== 'none' && step.value !== 'done') timer = setInterval(() => { void look() }, LOOK_EVERY_MS)
  }, { immediate: true })

  function becameMember() {
    if (step.value === 'done') return
    clearInterval(timer)
    saving.value = false
    step.value = 'done'
    onMember()
  }

  return {
    step, asking, saving, later, error,
    ask: () => (asking.value ? Promise.resolve() : askOnce({ api, asking, error, note })),
    notNow: () => { later.value = true },
    openForm: () => { error.value = ''; step.value = 'form' },
    stayGuest: () => { step.value = 'visit' },
    async signUp(username: string, password: string) {
      if (saving.value) return
      error.value = signupProblem(username, password)
      if (error.value) return
      saving.value = true
      try {
        const answer = await within(api.signUp(username.trim(), password).then(() => 'member' as const), ANSWER_WAIT_MS, 'late' as const)
        if (answer === 'member') becameMember()
        else error.value = t('guest.member.errors.failed')
      } catch (err) {
        error.value = err instanceof GuestApiError ? err.message : t('guest.member.errors.failed')
      } finally {
        saving.value = false
      }
    },
    /** The server ended the visit because of a sign-up. True when it was the one of this page: its answer may be late, or lost. */
    signedUpHere() {
      if (!saving.value && step.value !== 'done') return false
      becameMember()
      return true
    },
    /** A visit begins or ends. */
    reset() { step.value = 'visit'; later.value = false; error.value = '' },
    dispose() { stopLooking(); clearInterval(timer) }
  }
}
