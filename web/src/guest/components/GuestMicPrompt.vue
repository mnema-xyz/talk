<script setup lang="ts">
import { Mic } from '@lucide/vue'
import GuestBrand from './GuestBrand.vue'
import type { GuestMicState } from '../lib/guestCall'

defineProps<{
  micState: GuestMicState
}>()

const emit = defineEmits<{ allow: []; listenOnly: [] }>()
</script>

<template>
  <main
    class="min-h-full w-full flex flex-col items-center justify-between px-5 py-6 mx-auto max-w-md"
    data-testid="guest-mic-prompt"
  >
    <GuestBrand />

    <div class="flex-1 flex flex-col items-center justify-center gap-6 text-center py-8">
      <div
        aria-hidden="true"
        class="w-38 h-38 rounded-full border border-mnema-mint/20 flex items-center justify-center"
      >
        <div class="w-28 h-28 rounded-full border border-mnema-mint/40 flex items-center justify-center">
          <div class="w-18 h-18 rounded-full border-2 border-dashed border-mnema-mint bg-mnema-accent-subtle text-mnema-mint flex items-center justify-center">
            <Mic class="w-7 h-7" />
          </div>
        </div>
      </div>

      <div class="space-y-2 max-w-xs">
        <h1 class="text-2xl font-bold tracking-tight text-mnema-text text-balance">
          {{ $t('guest.mic.heading') }}
        </h1>
        <p class="text-base leading-relaxed text-mnema-muted text-balance">
          {{ micState === 'denied' ? $t('guest.mic.denied') : $t('guest.mic.body') }}
        </p>
      </div>
    </div>

    <div class="w-full flex flex-col gap-2.5">
      <button
        type="button"
        class="btn btn-primary w-full min-h-12 text-base"
        :aria-busy="micState === 'prompting' ? 'true' : undefined"
        :disabled="micState === 'prompting'"
        data-testid="guest-mic-allow"
        @click="emit('allow')"
      >
        {{ micState === 'prompting' ? $t('guest.mic.asking') : $t('guest.mic.allow') }}
      </button>

      <button
        type="button"
        class="btn btn-secondary w-full min-h-12 text-base"
        data-testid="guest-mic-listen"
        @click="emit('listenOnly')"
      >
        {{ $t('guest.mic.listenOnly') }}
      </button>
    </div>
  </main>
</template>
