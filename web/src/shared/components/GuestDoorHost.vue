<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { Lock } from '@lucide/vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { usePermissionsStore } from '../../stores/permissions'
import { locale, t } from '../../i18n'
import { requestAdminTab } from '../lib/adminRequest'
import { clockDay, remainingMinutes } from '../lib/guestDoor'
import { closeShareLink, shareTarget } from '../lib/shareLink'
import { timeShort } from '../lib/time'
import ShareLinkDialog from './ShareLinkDialog.vue'
import GuestRequests from './GuestRequests.vue'
import TakeInDialog from './TakeInDialog.vue'
import { closeTakeIn, takeInTarget } from '../lib/guestMembershipActions'

const auth = useAuthStore()
const chat = useChatStore()
const door = useGuestDoorStore()
const perms = usePermissionsStore()

const isAdmin = computed(() => auth.isAdmin || perms.can('administrator'))

function refresh() {
  if (auth.user) void door.load()
}

function loadAdminIfNeeded() {
  if (door.released && isAdmin.value && !door.adminReady) void door.loadAdmin()
}

onMounted(refresh)
watch(() => auth.user?.id, refresh)
watch(() => door.released && isAdmin.value, loadAdminIfNeeded, { immediate: true })
watch(() => chat.activeChannel?.id, id => { if (id) void door.loadChannel(id) })
watch(() => chat.activeThread?.channel_id, id => { if (id) void door.loadChannel(id) })

const banner = computed(() => door.open && door.paused && isAdmin.value)

const untilPhrase = computed(() => {
  const until = door.pause?.until
  if (!until) return ''
  const now = new Date(door.now)
  const time = timeShort(until, locale.value)
  const when = t(clockDay(until, now) === 'tomorrow' ? 'guestDoor.pausedWhenTomorrow' : 'guestDoor.pausedWhenToday', { time })
  const left = remainingMinutes(until, now)
  const leftText = left.hours > 0 ? t('guestDoor.timeLeft', left) : t('guestDoor.timeLeftMin', { minutes: left.minutes })
  return `${t('guestDoor.pausedBannerUntil', { when })} ${leftText}`
})

function endPause() {
  void door.setPause(false, false)
}

function openSettings() {
  requestAdminTab('invites')
}
</script>

<template>
  <ShareLinkDialog v-if="shareTarget" :target="shareTarget" @close="closeShareLink" />
  <TakeInDialog v-if="takeInTarget" :key="takeInTarget" :user-id="takeInTarget" @close="closeTakeIn" />
  <GuestRequests />
  <div
    v-if="banner"
    data-testid="guest-pause-banner"
    role="status"
    class="flex flex-wrap items-center gap-3 border-b border-mnema-warning/35 bg-mnema-warning/10 px-4 py-2 text-sm text-mnema-text"
  >
    <Lock class="h-4 w-4 shrink-0 text-mnema-warning" aria-hidden="true" />
    <p class="min-w-0 flex-1 basis-52 text-pretty">
      <strong class="font-semibold">{{ $t('guestDoor.pausedBannerLead') }}</strong><template v-if="untilPhrase">{{ ' ' }}{{ untilPhrase }}</template>
    </p>
    <div class="ml-auto flex shrink-0 items-center gap-2">
      <button type="button" class="btn btn-ghost shrink-0" data-testid="guest-pause-settings" @click="openSettings">{{ $t('account.settings') }}</button>
      <button type="button" class="btn btn-secondary shrink-0" data-testid="guest-pause-end" @click="endPause">{{ $t('guestDoor.endNow') }}</button>
    </div>
  </div>
</template>
