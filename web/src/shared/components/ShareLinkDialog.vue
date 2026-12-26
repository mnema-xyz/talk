<script setup lang="ts">
import { computed, onMounted, shallowRef } from 'vue'
import { Copy } from '@lucide/vue'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { caughtErrorMessage } from '../lib/api'
import { copyToClipboard } from '../lib/clipboard'
import { confirm } from '../lib/confirm'
import { LINK_HOURS, clockDay, guestCap, guestLinkUrl, type LinkHours } from '../lib/guestDoor'
import type { ShareTarget } from '../lib/shareLink'
import { rovingKeydown } from '../lib/rovingFocus'
import { locale, t } from '../../i18n'
import { timeShort } from '../lib/time'
import BaseDialog from './BaseDialog.vue'

const props = defineProps<{ target: ShareTarget }>()
const emit = defineEmits<{ close: [] }>()
const door = useGuestDoorStore()
const hours = shallowRef<LinkHours>(4)
const guests = shallowRef(10)
const ask = shallowRef(false)
const busy = shallowRef(false)
const error = shallowRef('')

const warnKey = computed(() => (props.target.scope === 'talk' ? 'guestDoor.warnTalk' : props.target.scope === 'post' ? 'guestDoor.warnPost' : 'guestDoor.warnChat'))
const waitMinutes = computed(() => (props.target.scope === 'talk' ? door.speakWait : door.writeWait))
const waitKey = computed(() => (props.target.scope === 'talk' ? 'guestDoor.waitSpeak' : 'guestDoor.waitWrite'))
const placeLinks = computed(() => door.links.filter(link => link.channel_id === props.target.channelId && (props.target.scope === 'post' ? link.post_id === props.target.postId : !link.post_id)))
const shown = computed(() => {
  const working = placeLinks.value.filter(link => link.works)
  return working.length ? working[working.length - 1] : null
})
const atLimit = computed(() => door.links.filter(link => link.works).length >= door.maxLive)
const host = computed(() => (typeof window === 'undefined' ? '' : window.location.host))
const countKey = computed(() => (props.target.scope === 'talk' ? 'guestDoor.inTalk' : props.target.scope === 'post' ? 'guestDoor.inPost' : 'guestDoor.inChannel'))

onMounted(() => { void door.load() })

function pickHour(index: number) {
  const next = LINK_HOURS[index]
  if (next) hours.value = next
}

function stepGuests(by: number) {
  const next = guestCap(guests.value + by)
  if (next !== null) guests.value = next
}

async function make() {
  if (busy.value || atLimit.value) return
  busy.value = true
  error.value = ''
  try {
    const link = await door.make({
      channelId: props.target.channelId,
      scope: props.target.scope,
      postId: props.target.postId,
      hours: hours.value,
      guests: guests.value,
      ask: ask.value
    })
    if (!link) error.value = t('guestDoor.badNumber')
  } catch (e) {
    error.value = caughtErrorMessage(e, t('guestDoor.makeFailed'))
  } finally {
    busy.value = false
  }
}

function copy(code: string) {
  void copyToClipboard(guestLinkUrl(code, window.location.origin), t('guestDoor.copied'))
}

async function closeOne(id: string) {
  const ok = await confirm({ title: t('guestDoor.closeTitle'), body: t('guestDoor.closeBody'), confirmLabel: t('guestDoor.close'), danger: true })
  if (!ok) return
  error.value = ''
  if (!(await door.closeLink(id))) error.value = t('guestDoor.closeFailed')
}

function clock(iso: string): string {
  const time = timeShort(iso, locale.value)
  if (!time) return iso
  return clockDay(iso) === 'tomorrow' ? t('guestDoor.pausedWhenTomorrow', { time }) : time
}
</script>

<template>
  <BaseDialog
    :title="$t('guestDoor.title', { name: target.name })"
    :subtitle="shown ? $t('guestDoor.subtitle') : ''"
    sheet
    wrap-title
    panel-class="max-w-[520px]"
    :describedby="shown ? '' : 'share-warning'"
    @close="emit('close')"
  >
    <div class="space-y-4 overflow-y-auto px-6 py-5" data-testid="share-link-dialog">
      <template v-if="!shown">
        <p id="share-warning" data-testid="share-warning" class="rounded-lg border border-mnema-warning/40 bg-mnema-warning/10 px-3.5 py-2.5 text-sm text-pretty text-mnema-text">{{ $t(warnKey, { name: target.name }) }}</p>
        <p v-if="waitMinutes > 0" data-testid="share-wait" class="text-sm text-mnema-muted">{{ $t(waitKey, { minutes: waitMinutes }) }}</p>
        <form v-if="!atLimit" class="space-y-4" @submit.prevent="make">
          <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <fieldset class="space-y-2">
              <legend class="text-xs font-semibold uppercase tracking-wide text-mnema-tertiary">{{ $t('guestDoor.life') }}</legend>
              <div role="radiogroup" :aria-label="$t('guestDoor.life')" class="flex flex-wrap gap-1.5">
                <button
                  v-for="(span, index) in LINK_HOURS"
                  :key="span"
                  type="button"
                  role="radio"
                  data-testid="share-hours"
                  :aria-checked="hours === span ? 'true' : 'false'"
                  :tabindex="hours === span ? 0 : -1"
                  :class="['chip', hours === span && 'border-mnema-accent/40 bg-mnema-accent/15 font-semibold text-mnema-accent']"
                  @click="pickHour(index)"
                  @keydown="rovingKeydown($event, index, LINK_HOURS.length, pickHour)"
                >{{ $t('guestDoor.lifeHours', { count: span }) }}</button>
              </div>
            </fieldset>
            <div class="space-y-2">
              <p class="text-xs font-semibold uppercase tracking-wide text-mnema-tertiary">{{ $t('guestDoor.guestsAtOnce') }}</p>
              <div class="inline-flex items-center gap-2" role="group" :aria-label="$t('guestDoor.guestsAtOnce')">
                <button type="button" class="btn btn-secondary btn-sm min-w-10" data-testid="share-guests-less" :aria-label="$t('guestDoor.guestsLess')" :disabled="guests <= 1" @click="stepGuests(-1)">−</button>
                <span data-testid="share-guests" class="min-w-8 text-center text-base font-semibold tabular-nums text-mnema-text">{{ guests }}</span>
                <button type="button" class="btn btn-secondary btn-sm min-w-10" data-testid="share-guests-more" :aria-label="$t('guestDoor.guestsMore')" :disabled="guests >= 10" @click="stepGuests(1)">+</button>
              </div>
            </div>
          </div>
          <div class="flex items-center justify-between gap-4">
            <span class="min-w-0">
              <span class="block text-sm font-medium text-mnema-text">{{ $t('guestDoor.ask') }}</span>
              <span class="mt-0.5 block text-[13px] leading-[18px] text-mnema-tertiary">{{ $t('guestDoor.askHint') }}</span>
            </span>
            <button type="button" role="switch" class="switch shrink-0" data-testid="share-ask" :aria-checked="ask ? 'true' : 'false'" :aria-label="$t('guestDoor.ask')" @click="ask = !ask" />
          </div>
          <button type="submit" class="btn btn-primary btn-lg w-full" data-testid="share-make" :disabled="busy">{{ $t('guestDoor.make') }}</button>
        </form>
        <p v-else data-testid="share-limit" class="text-sm text-mnema-muted">{{ $t('guestDoor.limit', { count: door.maxLive }) }}</p>
      </template>

      <template v-else>
        <div v-if="shown.code" class="space-y-3.5 rounded-xl border border-mnema-border bg-mnema-canvas p-4 sm:p-[18px]">
          <p data-testid="share-url" class="break-words text-center font-mono text-lg leading-snug sm:text-2xl sm:leading-8">
            <span class="text-mnema-muted">{{ host }}/j/<wbr></span><span class="whitespace-nowrap font-semibold text-mnema-text">{{ shown.code }}</span>
          </p>
          <button type="button" class="btn btn-primary btn-lg w-full" data-testid="share-copy" @click="copy(shown.code)"><Copy class="h-4 w-4" aria-hidden="true" />{{ $t('guestDoor.copy') }}</button>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="rounded-[10px] border border-mnema-hairline px-3.5 py-3">
            <p class="text-[13px] leading-[18px] text-mnema-tertiary">{{ $t('guestDoor.worksUntilLabel') }}</p>
            <p data-testid="share-until" class="mt-0.5 text-base leading-6 font-semibold text-mnema-text">{{ clock(shown.expires_at) }}</p>
          </div>
          <div class="rounded-[10px] border border-mnema-hairline px-3.5 py-3">
            <p class="text-[13px] leading-[18px] text-mnema-tertiary">{{ $t(countKey) }}</p>
            <p data-testid="share-using" class="mt-0.5 text-base leading-6 font-semibold text-mnema-text">{{ $t('guestDoor.using', { count: shown.guests, max: shown.max_guests }) }}</p>
          </div>
        </div>
        <div class="flex items-center justify-between gap-4">
          <span class="min-w-0">
            <span class="block text-sm font-medium text-mnema-text">{{ $t('guestDoor.askBefore') }}</span>
            <span class="mt-0.5 block text-[13px] leading-[18px] text-mnema-tertiary">{{ $t('guestDoor.askHint') }}</span>
          </span>
          <!-- The link stores this choice. No route changes it afterwards, so the switch shows it read-only. -->
          <button type="button" role="switch" class="switch shrink-0" disabled data-testid="share-ask-made" :aria-checked="shown.ask ? 'true' : 'false'" :aria-label="$t('guestDoor.askBefore')" />
        </div>
        <div class="flex flex-wrap items-center justify-between gap-4 border-t border-mnema-hairline pt-4">
          <p id="close-link-warning" data-testid="close-link-warning" class="min-w-0 flex-1 text-[13px] leading-[18px] text-pretty text-mnema-muted">{{ $t('guestDoor.closeWhenDone') }}</p>
          <button type="button" class="btn btn-danger shrink-0" data-testid="close-link" aria-describedby="close-link-warning" @click="closeOne(shown.id)">{{ $t('guestDoor.close') }}</button>
        </div>
      </template>
      <p v-if="error" role="alert" class="text-sm text-mnema-danger">{{ error }}</p>
    </div>
    <footer v-if="shown" class="flex justify-end border-t border-mnema-hairline px-6 py-3.5">
      <button type="button" class="btn btn-secondary" data-testid="share-done" @click="emit('close')">{{ $t('guestDoor.done') }}</button>
    </footer>
  </BaseDialog>
</template>
