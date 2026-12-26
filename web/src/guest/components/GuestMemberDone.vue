<script setup lang="ts">
import { computed } from 'vue'
import { Volume2 } from '@lucide/vue'
import type { GuestScope } from '../lib/guestRules'
import { initialsOf } from '../lib/guestText'
import { t } from '../lib/guestI18n'

const props = defineProps<{ name: string; communityName: string; scope: GuestScope }>()
const emit = defineEmits<{ back: [] }>()

const label = computed(() => t(props.scope === 'talk' ? 'guest.member.backTalk' : props.scope === 'chat' ? 'guest.member.backChat' : 'guest.member.backPost'))
</script>

<template>
  <main class="min-h-full w-full max-w-md mx-auto px-5 py-6 flex flex-col" data-testid="guest-member-done">
    <div role="status" class="flex-1 flex flex-col items-center justify-center gap-6 text-center py-8">
      <span
        aria-hidden="true"
        class="w-24 h-24 rounded-full border-2 border-mnema-accent bg-mnema-band text-mnema-mint flex items-center justify-center text-4xl font-semibold"
      >{{ initialsOf(name) }}</span>
      <div class="space-y-2 max-w-xs">
        <h1 class="text-2xl font-bold tracking-tight text-mnema-text text-balance wrap-anywhere">{{ $t('guest.member.doneHeading', { name }) }}</h1>
        <p class="text-base leading-relaxed text-mnema-muted text-balance">{{ $t('guest.member.doneBody', { community: communityName || 'Mnema Talk' }) }}</p>
      </div>
    </div>
    <button type="button" class="btn btn-primary w-full min-h-12 text-base" data-testid="guest-member-back" @click="emit('back')">
      <Volume2 v-if="scope === 'talk'" class="w-5 h-5" aria-hidden="true" />
      {{ label }}
    </button>
  </main>
</template>
