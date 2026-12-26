// What a member does about one guest: take in, take back, close the link the
// guest came through, delete at once. Each asks first and says what happens.
import { shallowRef } from 'vue'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useGuestMembershipStore } from '../../stores/guestMembership'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { requestAdminTab } from './adminRequest'
import { api, caughtErrorMessage, isApiError } from './api'
import { confirm } from './confirm'

/** The guest whose "Take in as a member" window is open. */
export const takeInTarget = shallowRef<string | null>(null)

export function openTakeIn(id: string) { takeInTarget.value = id }
export function closeTakeIn() { takeInTarget.value = null }

export async function takeBack(id: string, name: string) {
  const ok = await confirm({
    title: t('guestDoor.takeBackTitle', { name }),
    body: t('guestDoor.takeBackBody', { name }),
    confirmLabel: t('guestDoor.takeBackConfirm', { name })
  })
  if (!ok) return
  try {
    await useGuestMembershipStore().takeBack(id)
  } catch (e) {
    useToastStore().error(caughtErrorMessage(e, t('guestDoor.takeBackFailed')))
  }
}

export async function closeGuestLink(linkId: string, title: string) {
  const ok = await confirm({ title, body: t('guestDoor.closeOthersBody'), confirmLabel: t('guestDoor.close'), danger: true })
  if (!ok) return
  if (!(await useGuestDoorStore().closeLink(linkId))) useToastStore().error(t('guestDoor.closeFailed'))
}

/** True when the guest's row is to be taken away: deleted, gone, or a member by now. */
export async function deleteGuestNow(id: string, name: string, since: string): Promise<boolean> {
  const body = t('guestDoor.eraseBody', { name })
  const ok = await confirm({
    title: t('guestDoor.eraseTitle', { name }),
    body: since ? `${since} ${body}` : body,
    confirmLabel: t('guestDoor.eraseConfirm', { name }),
    danger: true
  })
  if (!ok) return false
  try {
    await api(`/api/admin/guests/${encodeURIComponent(id)}`, { method: 'DELETE' })
    return true
  } catch (e) {
    const message = caughtErrorMessage(e, t('guestDoor.eraseFailed'))
    if (isApiError(e) && e.status === 409 && e.message === t('errors.detail.guestReported')) {
      if (await confirm({ title: t('guestDoor.reportOpenTitle'), body: message, confirmLabel: t('guestDoor.openReports') })) requestAdminTab('reports')
      return false
    }
    useToastStore().error(message)
    return isApiError(e) && (e.status === 404 || e.status === 409)
  }
}
