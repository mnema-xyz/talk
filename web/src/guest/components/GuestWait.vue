<script setup lang="ts">
// The link asks: somebody inside has to say yes. Who that is, or how many are there, is not told before.
import { User } from '@lucide/vue'
import { initialsOf } from '../lib/guestText'
import GuestBrand from './GuestBrand.vue'

defineProps<{ name: string }>()
const emit = defineEmits<{ cancel: [] }>()
</script>

<template>
  <main class="min-h-full w-full flex flex-col items-center justify-between px-5 py-6 mx-auto max-w-md" data-testid="guest-wait">
    <GuestBrand />
    <div role="status" aria-live="polite" class="flex-1 flex flex-col items-center justify-center gap-7 text-center py-8">
      <div aria-hidden="true" class="flex items-center justify-center gap-2.5">
        <span
          v-for="n in 3"
          :key="n"
          class="w-14 h-14 rounded-full bg-mnema-band border border-mnema-mint/30 text-mnema-mint flex items-center justify-center shrink-0"
        ><User class="w-6 h-6" /></span>
        <span class="w-14 h-14 rounded-full border-2 border-dashed border-mnema-mint bg-mnema-accent-subtle text-mnema-mint flex items-center justify-center text-xl font-semibold shrink-0">
          {{ initialsOf(name) }}
        </span>
      </div>
      <div class="space-y-2 max-w-xs">
        <h1 class="text-2xl font-bold tracking-tight text-mnema-text text-balance">{{ $t('guest.wait.heading') }}</h1>
        <p class="text-base leading-relaxed text-mnema-muted text-balance">{{ $t('guest.wait.body') }}</p>
      </div>
    </div>
    <button type="button" class="btn btn-secondary w-full min-h-12 text-base" data-testid="guest-wait-cancel" @click="emit('cancel')">
      {{ $t('guest.wait.cancel') }}
    </button>
  </main>
</template>
