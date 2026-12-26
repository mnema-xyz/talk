<script setup lang="ts">
import { shallowRef } from 'vue'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useToastStore } from '../../stores/toast'
import { confirm } from '../../shared/lib/confirm'
import { pauseHours } from '../../shared/lib/guestDoor'
import { t } from '../../i18n'

// The lockdown window also offers to send every guest out. Hidden while the door is shut.
const door = useGuestDoorStore()
const toasts = useToastStore()
const hours = shallowRef(1)
const busy = shallowRef(false)
const hourError = shallowRef('')

async function clear() {
  const span = pauseHours(Number(hours.value))
  if (span === null) {
    hourError.value = t('guestDoor.badHours')
    return
  }
  hourError.value = ''
  const ok = await confirm({ title: t('guestDoor.allOutTitle'), body: t('guestDoor.allOutHint'), confirmLabel: t('guestDoor.allOut'), danger: true })
  if (!ok) return
  busy.value = true
  const done = await door.setPause(true, true, span)
  busy.value = false
  if (!done) toasts.error(t('guestDoor.pauseFailed'))
}
</script>

<template>
  <div v-if="door.released" data-testid="guest-lockout" class="flex flex-wrap items-end gap-2 border-t border-mnema-hairline pt-3">
    <div class="space-y-1">
      <label for="guest-lockout-hours" class="block text-xs font-medium uppercase tracking-wider text-mnema-muted font-mono">{{ $t('guestDoor.hours') }}</label>
      <input id="guest-lockout-hours" v-model.number="hours" data-testid="guest-lockout-hours" type="number" min="1" max="24" step="1" inputmode="numeric" :aria-invalid="hourError ? 'true' : 'false'" class="w-24 rounded-md border border-mnema-border-field bg-mnema-surface px-3 py-2 text-sm text-mnema-text" />
      <p v-if="hourError" role="alert" class="text-xs text-mnema-danger">{{ hourError }}</p>
    </div>
    <button type="button" class="btn btn-danger btn-sm" data-testid="guest-all-out" :disabled="busy" @click="clear">{{ $t('guestDoor.allOut') }}</button>
    <p class="basis-full text-xs text-mnema-muted">{{ $t('guestDoor.allOutHint') }}</p>
  </div>
</template>
