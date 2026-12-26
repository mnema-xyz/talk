<script setup lang="ts">
import { shallowRef } from 'vue'
import { Check, Copy, MicOff } from '@lucide/vue'
import GuestBrand from './GuestBrand.vue'
import { t } from '../lib/guestI18n'

const emit = defineEmits<{ listenOnly: [] }>()

const copyStatus = shallowRef<'idle' | 'copied' | 'failed'>('idle')
const statusText = shallowRef('')

async function copyLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(window.location.href)
    copyStatus.value = 'copied'
    statusText.value = t('guest.inApp.copied')
  } catch {
    copyStatus.value = 'failed'
    statusText.value = t('guest.inApp.copyFailed')
  }
}
</script>

<template>
  <main
    class="min-h-full w-full flex flex-col items-center justify-between px-5 py-6 mx-auto max-w-md"
    data-testid="guest-inapp-hint"
  >
    <GuestBrand />

    <div
      role="status"
      aria-live="polite"
      class="flex-1 flex flex-col items-center justify-center gap-7 text-center py-8"
    >
      <div
        aria-hidden="true"
        class="w-22 h-22 rounded-full bg-mnema-surface border border-mnema-border-strong text-mnema-muted flex items-center justify-center"
      >
        <MicOff class="w-8 h-8" />
      </div>

      <div class="space-y-2 max-w-xs">
        <h1 class="text-2xl font-bold tracking-tight text-mnema-text text-balance">
          {{ $t('guest.inApp.heading') }}
        </h1>
        <p class="text-base leading-relaxed text-mnema-muted text-balance">
          {{ $t('guest.inApp.body') }}
        </p>
      </div>
    </div>

    <div class="w-full flex flex-col gap-2.5">
      <button
        type="button"
        class="btn btn-primary w-full min-h-13 text-base"
        data-testid="guest-inapp-copy"
        @click="copyLink"
      >
        <Check v-if="copyStatus === 'copied'" class="w-5 h-5" aria-hidden="true" />
        <Copy v-else class="w-5 h-5" aria-hidden="true" />
        <span>{{ copyStatus === 'copied' ? $t('guest.inApp.copied') : $t('guest.inApp.copyLink') }}</span>
      </button>

      <p
        v-if="statusText"
        role="status"
        aria-live="polite"
        class="text-center text-xs text-mnema-muted"
        data-testid="guest-inapp-status"
      >
        {{ statusText }}
      </p>

      <button
        type="button"
        class="btn btn-secondary w-full min-h-12 text-base"
        data-testid="guest-inapp-listen"
        @click="emit('listenOnly')"
      >
        {{ $t('guest.inApp.listenOnly') }}
      </button>
    </div>
  </main>
</template>
