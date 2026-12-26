<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { Lock } from '@lucide/vue'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import GuestVisitList from './GuestVisitList.vue'
import { useToastStore } from '../../stores/toast'
import { confirm } from '../../shared/lib/confirm'
import { clockDay, PAUSE_HOURS, pauseHours, remainingMinutes } from '../../shared/lib/guestDoor'
import { guestFacingName } from '../../shared/lib/guestName'
import { timeShort } from '../../shared/lib/time'
import { locale, t } from '../../i18n'
import type { GuestLink } from '../../types/rest'
import type { GuestWho } from '../../shared/lib/guestDoor'

const door = useGuestDoorStore()
const chat = useChatStore()
const toasts = useToastStore()
const hours = shallowRef<(typeof PAUSE_HOURS)[number]>(6)
const mode = shallowRef<'stay' | 'out'>('stay')
const busy = shallowRef(false)
const hourError = shallowRef('')

function loadIfReleased() {
  if (door.released) void door.loadAdmin()
}

onMounted(loadIfReleased)
watch(() => door.released, loadIfReleased)

async function save(next: { enabled: boolean; who: GuestWho }) {
  if (busy.value) return
  busy.value = true
  const ok = await door.saveSettings(next)
  busy.value = false
  if (ok) toasts.success(t('guestDoor.saved'))
  else toasts.error(t('guestDoor.saveFailed'))
}

function toggle() {
  void save({ enabled: !door.enabled, who: door.who })
}

function setWho(next: GuestWho) {
  if (next !== door.who) void save({ enabled: door.enabled, who: next })
}

const previewUntil = computed(() => new Date(door.now + hours.value * 3_600_000).toISOString())

function endsAt(iso: string): string {
  const time = timeShort(iso, locale.value)
  return t(clockDay(iso, new Date(door.now)) === 'tomorrow' ? 'guestDoor.endsTomorrow' : 'guestDoor.endsToday', { time })
}

function pausedNote(iso: string): string {
  const left = remainingMinutes(iso, new Date(door.now))
  const leftText = left.hours > 0 ? t('guestDoor.timeLeft', left) : t('guestDoor.timeLeftMin', { minutes: left.minutes })
  return t('guestDoor.afterwards', { left: leftText })
}

function placeName(channelId: string): string {
  return chat.allChannels.find(channel => channel.id === channelId)?.name ?? ''
}

function makerName(id: string): string {
  const member = chat.members.find(item => item.id === id)
  return member ? guestFacingName(member) : ''
}

function linkUntil(iso: string): string {
  const time = timeShort(iso, locale.value)
  return clockDay(iso, new Date(door.now)) === 'tomorrow' ? t('guestDoor.pausedWhenTomorrow', { time }) : time
}

function byLine(link: GuestLink): string {
  const time = linkUntil(link.expires_at)
  const name = makerName(link.created_by)
  return name ? t('guestDoor.byUntil', { name, time }) : t('guestDoor.untilTime', { time })
}

function closeLabel(link: GuestLink): string {
  const label = link.code || placeName(link.channel_id)
  return label ? t('guestDoor.closeNamed', { label }) : t('guestDoor.close')
}

async function shut() {
  const span = pauseHours(hours.value)
  if (span === null) {
    hourError.value = t('guestDoor.badHours')
    return
  }
  hourError.value = ''
  const removeGuests = mode.value === 'out'
  if (removeGuests) {
    const ok = await confirm({ title: t('guestDoor.allOutTitle'), body: t('guestDoor.allOutHint'), confirmLabel: t('guestDoor.shutDoor'), danger: true })
    if (!ok) return
  }
  busy.value = true
  const done = await door.setPause(true, removeGuests, span)
  busy.value = false
  if (!done) toasts.error(t('guestDoor.pauseFailed'))
}

async function endPause() {
  busy.value = true
  const done = await door.setPause(false, false)
  busy.value = false
  if (!done) toasts.error(t('guestDoor.pauseFailed'))
}

async function closeLink(id: string) {
  const ok = await confirm({ title: t('guestDoor.closeTitle'), body: t('guestDoor.closeBody'), confirmLabel: t('guestDoor.close'), danger: true })
  if (!ok) return
  if (!(await door.closeLink(id))) toasts.error(t('guestDoor.closeFailed'))
}
</script>

<template>
  <section v-if="door.released && door.adminReady && !door.adminDenied" data-testid="guest-admin" class="space-y-6">
    <section class="rounded-[10px] border border-mnema-hairline bg-mnema-surface">
      <div class="flex items-center justify-between gap-5 px-5 py-[18px]">
        <div class="min-w-0 flex-1">
          <h3 class="text-base leading-[22px] font-semibold text-mnema-text">{{ $t('guestDoor.adminTitle') }}</h3>
          <p class="mt-1 text-sm leading-5 text-pretty text-mnema-muted">{{ $t('guestDoor.adminExplain') }}</p>
        </div>
        <button type="button" role="switch" class="switch shrink-0" data-testid="guest-enabled" :aria-checked="door.enabled ? 'true' : 'false'" :aria-label="$t('guestDoor.adminTitle')" :disabled="busy" @click="toggle" />
      </div>
      <p class="px-5 pb-[18px] text-[13px] leading-[18px] text-pretty text-mnema-tertiary">{{ $t('guestDoor.adminOff') }}</p>
    </section>

    <section v-if="door.paused" role="status" data-testid="guest-paused" class="flex flex-wrap items-center justify-between gap-5 rounded-[10px] border border-mnema-warning/45 bg-mnema-warning/10 px-5 py-[18px]">
      <div class="min-w-0 flex-1 basis-56">
        <h3 class="flex items-center gap-2.5 text-base leading-[22px] font-semibold text-mnema-text">
          <Lock class="h-[18px] w-[18px] shrink-0 text-mnema-warning" aria-hidden="true" />
          <span>{{ $t('guestDoor.pausedTitle') }}</span>
        </h3>
        <p v-if="door.pause?.until" data-testid="guest-paused-ends" class="mt-2.5 text-[22px] leading-7 font-semibold text-mnema-text">{{ endsAt(door.pause.until) }}</p>
        <p v-if="door.pause?.until" class="mt-0.5 text-sm leading-5 text-pretty text-mnema-muted">{{ pausedNote(door.pause.until) }}</p>
      </div>
      <button type="button" class="btn btn-primary btn-lg shrink-0" data-testid="guest-paused-end" :disabled="busy" @click="endPause">{{ $t('guestDoor.endNow') }}</button>
    </section>

    <section v-else class="space-y-3.5 rounded-[10px] border border-mnema-hairline bg-mnema-surface px-5 py-[18px]">
      <div>
        <h3 class="text-base leading-[22px] font-semibold text-mnema-text">{{ $t('guestDoor.floodLegend') }}</h3>
        <p class="mt-1 text-sm leading-5 text-mnema-muted">{{ $t('guestDoor.floodHint') }}</p>
      </div>
      <fieldset class="grid gap-2.5 sm:grid-cols-2">
        <legend class="sr-only">{{ $t('guestDoor.floodLegend') }}</legend>
        <label data-testid="guest-pause-links" :class="['flex cursor-pointer gap-3 rounded-[10px] border p-3.5 transition-colors', mode === 'stay' ? 'border-mnema-accent bg-mnema-elevated' : 'border-mnema-hairline bg-mnema-canvas hover:border-mnema-border-strong']">
          <input type="radio" name="guest-flood-mode" value="stay" :checked="mode === 'stay'" :disabled="busy" class="mt-0.5 shrink-0" @change="mode = 'stay'" />
          <span class="min-w-0">
            <span class="block text-sm leading-5 font-semibold text-mnema-text">{{ $t('guestDoor.pauseLinks') }}</span>
            <span class="mt-0.5 block text-[13px] leading-[18px] text-pretty text-mnema-muted">{{ $t('guestDoor.pauseLinksHint') }}</span>
          </span>
        </label>
        <label data-testid="guest-all-out" :class="['flex cursor-pointer gap-3 rounded-[10px] border p-3.5 transition-colors', mode === 'out' ? 'border-mnema-accent bg-mnema-elevated' : 'border-mnema-hairline bg-mnema-canvas hover:border-mnema-border-strong']">
          <input type="radio" name="guest-flood-mode" value="out" :checked="mode === 'out'" :disabled="busy" class="mt-0.5 shrink-0" @change="mode = 'out'" />
          <span class="min-w-0">
            <span class="block text-sm leading-5 font-semibold text-mnema-text">{{ $t('guestDoor.floodOut') }}</span>
            <span class="mt-0.5 block text-[13px] leading-[18px] text-pretty text-mnema-muted">{{ $t('guestDoor.floodOutHint') }}</span>
          </span>
        </label>
      </fieldset>
      <div class="flex flex-wrap items-center gap-1.5" role="group" data-testid="guest-pause-hours" :aria-label="$t('guestDoor.forHours')">
        <span class="mr-1.5 text-sm text-mnema-muted">{{ $t('guestDoor.forHours') }}</span>
        <button
          v-for="span in PAUSE_HOURS"
          :key="span"
          type="button"
          class="chip"
          data-testid="guest-pause-hour"
          :aria-pressed="hours === span ? 'true' : 'false'"
          :disabled="busy"
          @click="hours = span"
        >{{ $t('guestDoor.lifeHours', { count: span }) }}</button>
      </div>
      <p v-if="hourError" role="alert" class="text-xs text-mnema-danger">{{ hourError }}</p>
      <div class="flex flex-wrap items-center justify-between gap-4">
        <span data-testid="guest-pause-preview" class="text-base leading-6 font-semibold text-mnema-text">{{ endsAt(previewUntil) }}</span>
        <button type="button" class="btn btn-danger min-h-9 shrink-0" data-testid="guest-shut" :disabled="busy" @click="shut">{{ $t('guestDoor.shutDoor') }}</button>
      </div>
      <p class="text-[13px] leading-[18px] text-pretty text-mnema-tertiary">{{ $t('guestDoor.floodNote') }}</p>
    </section>

    <section class="space-y-2.5">
      <h3 class="text-sm leading-5 font-semibold text-mnema-text">{{ $t('guestDoor.whoLegend') }}</h3>
      <fieldset class="grid gap-2.5">
        <legend class="sr-only">{{ $t('guestDoor.whoLegend') }}</legend>
        <label data-testid="guest-who-create" :class="['flex cursor-pointer gap-3 rounded-[10px] border p-3.5 transition-colors', door.who === 'create_invites' ? 'border-mnema-accent bg-mnema-elevated' : 'border-mnema-hairline bg-mnema-canvas hover:border-mnema-border-strong']">
          <input type="radio" name="guest-who" value="create_invites" :checked="door.who === 'create_invites'" :disabled="busy" class="mt-0.5 shrink-0" @change="setWho('create_invites')" />
          <span class="min-w-0">
            <span class="block text-sm leading-5 font-semibold text-mnema-text">{{ $t('guestDoor.whoCreate') }}</span>
            <span class="mt-0.5 block text-[13px] leading-[18px] text-pretty text-mnema-muted">{{ $t('guestDoor.whoCreateHint') }}</span>
          </span>
        </label>
        <label data-testid="guest-who-manage" :class="['flex cursor-pointer gap-3 rounded-[10px] border p-3.5 transition-colors', door.who === 'manage_invites' ? 'border-mnema-accent bg-mnema-elevated' : 'border-mnema-hairline bg-mnema-canvas hover:border-mnema-border-strong']">
          <input type="radio" name="guest-who" value="manage_invites" :checked="door.who === 'manage_invites'" :disabled="busy" class="mt-0.5 shrink-0" @change="setWho('manage_invites')" />
          <span class="min-w-0">
            <span class="block text-sm leading-5 font-semibold text-mnema-text">{{ $t('guestDoor.whoManage') }}</span>
            <span class="mt-0.5 block text-[13px] leading-[18px] text-pretty text-mnema-muted">{{ $t('guestDoor.whoManageHint') }}</span>
          </span>
        </label>
      </fieldset>
    </section>

    <GuestVisitList />

    <section class="space-y-2.5" data-testid="guest-open-links" :aria-label="door.paused ? $t('guestDoor.pausedLinks') : $t('guestDoor.openLinks')">
      <h3 class="text-sm leading-5 font-semibold text-mnema-text">{{ door.paused ? $t('guestDoor.pausedLinks') : $t('guestDoor.openLinks') }}</h3>
      <p v-if="!door.adminLinks.length" class="text-sm text-mnema-muted">{{ $t('guestDoor.emptyLinks') }}</p>
      <ul v-else class="divide-y divide-mnema-hairline overflow-hidden rounded-[10px] border border-mnema-hairline bg-mnema-surface">
        <li v-for="link in door.adminLinks" :key="link.id" data-testid="guest-open-link" class="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-2.5">
          <span v-if="link.code" class="w-26 shrink-0 font-mono text-[15px] font-semibold text-mnema-text">{{ link.code }}</span>
          <div class="min-w-0 flex-1 basis-40">
            <p class="truncate text-sm leading-5 font-medium text-mnema-text">{{ placeName(link.channel_id) }}</p>
            <p class="text-[13px] leading-[18px] text-pretty text-mnema-tertiary">{{ byLine(link) }}</p>
          </div>
          <span class="whitespace-nowrap text-[13px] text-mnema-muted">{{ $t('guestDoor.usingLong', { count: link.guests, max: link.max_guests }) }}</span>
          <button type="button" class="btn btn-ghost shrink-0" data-testid="guest-open-close" :aria-label="closeLabel(link)" @click="closeLink(link.id)">{{ $t('guestDoor.closeRow') }}</button>
        </li>
      </ul>
    </section>
  </section>
</template>
