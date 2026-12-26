<script setup lang="ts">
// "You are a guest" with the way to an account: the bar above a chat, a post and the Talk on a phone, the card beside
// the Talk on a wide page.
import { computed } from 'vue'
import type { GuestMe } from '../../types/rest'

const props = withDefaults(defineProps<{
  membership: GuestMe['membership']
  /** "Not now" was chosen: the offer stays, small. */
  later: boolean
  asking: boolean
  error: string
  card?: boolean
}>(), { card: false })

const emit = defineEmits<{ ask: []; become: []; notNow: [] }>()

const offer = computed(() => props.membership === 'allowed' && !props.later)
const frame = computed(() => (props.card
  ? 'm-3 p-3.5 rounded-lg border border-mnema-hairline flex flex-col gap-2.5'
  : `min-h-13 shrink-0 px-4 bg-mnema-raised border-b border-mnema-hairline flex gap-2 ${offer.value ? 'flex-col py-3' : 'flex-wrap items-center justify-between gap-y-0.5 py-1.5'}`))
const action = computed(() => (props.card ? 'btn btn-secondary w-full' : 'min-h-10 text-sm font-semibold text-mnema-mint hover:underline'))
</script>

<template>
  <div :class="frame" data-testid="guest-membership" :data-membership="membership">
    <template v-if="offer">
      <div role="status">
        <p class="text-sm font-semibold text-mnema-text">{{ $t('guest.member.allowedHeading') }}</p>
        <p :class="['text-mnema-muted max-w-80', card ? 'text-xs leading-relaxed mt-0.5' : 'text-sm']">{{ $t('guest.member.allowedBody') }}</p>
      </div>
      <div :class="['flex gap-2', card ? 'flex-col' : 'items-center']">
        <button type="button" :class="['btn btn-primary', card ? 'w-full' : 'min-h-11']" data-testid="guest-become-member" @click="emit('become')">
          {{ $t('guest.member.become') }}
        </button>
        <button type="button" :class="['btn btn-ghost', card ? 'w-full' : 'min-h-11']" data-testid="guest-not-now" @click="emit('notNow')">
          {{ $t('guest.member.notNow') }}
        </button>
      </div>
    </template>
    <template v-else>
      <span :class="card ? 'text-xs text-mnema-muted' : 'text-sm text-mnema-muted'">{{ $t(card ? 'guest.barHere' : 'guest.bar') }}</span>
      <span v-if="membership === 'asked'" role="status" class="text-sm text-mnema-text" data-testid="guest-asked">{{ $t('guest.member.asked') }}</span>
      <button v-else-if="membership === 'allowed'" type="button" :class="action" data-testid="guest-become-member" @click="emit('become')">
        {{ $t('guest.member.become') }}
      </button>
      <button v-else type="button" :class="action" :disabled="asking" data-testid="guest-ask-member" @click="emit('ask')">
        {{ $t(asking ? 'guest.member.asking' : 'guest.member.ask') }}
      </button>
      <p v-if="error" role="alert" class="basis-full text-xs text-mnema-danger">{{ error }}</p>
    </template>
  </div>
</template>
