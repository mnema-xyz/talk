<script setup lang="ts">
import { computed } from 'vue'
import { Link2Off, LogOut, Users } from '@lucide/vue'
import GuestBrand from './GuestBrand.vue'
import { canRejoinEnd, canRetryEnd, type GuestEndKind, type GuestScope } from '../lib/guestRules'
import { t } from '../lib/guestI18n'

const props = withDefaults(defineProps<{
  kind: GuestEndKind
  scope?: GuestScope
}>(), {
  scope: 'talk'
})

const emit = defineEmits<{ retry: []; signIn: [] }>()

const heading = computed(() => {
  if (props.kind === 'removed') {
    return t(props.scope === 'talk' ? 'guest.end.removed.headingTalk' : 'guest.end.removed.headingOther')
  }
  return t(`guest.end.${props.kind}.heading`)
})

const body = computed(() => {
  if (props.kind === 'removed') {
    return t(props.scope === 'talk' ? 'guest.end.removed.bodyTalk' : 'guest.end.removed.bodyOther')
  }
  return t(`guest.end.${props.kind}.body`)
})

const showRetry = computed(() => canRetryEnd(props.kind))
const showRejoin = computed(() => canRejoinEnd(props.kind))
const accentRing = computed(() => props.kind === 'full' || props.kind === 'empty')
</script>

<template>
  <main
    class="min-h-full w-full flex flex-col items-center justify-between px-5 py-6 mx-auto max-w-md"
    data-testid="guest-end-screen"
    :data-end-kind="kind"
  >
    <GuestBrand />

    <div
      role="status"
      aria-live="polite"
      class="flex-1 flex flex-col items-center justify-center gap-6 text-center py-8"
    >
      <div
        aria-hidden="true"
        :class="[
          'w-20 h-20 rounded-full border-2 border-dashed flex items-center justify-center',
          accentRing ? 'border-mnema-mint text-mnema-mint' : 'border-mnema-tertiary text-mnema-tertiary'
        ]"
      >
        <Users v-if="kind === 'full' || kind === 'empty' || kind === 'no_answer'" class="w-7 h-7" />
        <LogOut v-else-if="kind === 'removed' || kind === 'left' || kind === 'nobody_here' || kind === 'time_over' || kind === 'over'" class="w-7 h-7" />
        <Link2Off v-else class="w-7 h-7" />
      </div>

      <div class="space-y-2 max-w-xs">
        <h1 class="text-2xl font-bold tracking-tight text-mnema-text text-balance">
          {{ heading }}
        </h1>
        <p class="text-base leading-relaxed text-mnema-muted text-balance">
          {{ body }}
        </p>
      </div>
    </div>

    <div class="w-full flex flex-col gap-2.5">
      <button
        v-if="showRetry"
        type="button"
        class="btn btn-primary w-full min-h-12 text-base"
        data-testid="guest-end-retry"
        @click="emit('retry')"
      >
        {{ $t('guest.end.tryAgain') }}
      </button>
      <button
        v-else-if="showRejoin"
        type="button"
        class="btn btn-primary w-full min-h-12 text-base"
        data-testid="guest-end-rejoin"
        @click="emit('retry')"
      >
        {{ $t('guest.end.rejoin') }}
      </button>

      <button
        v-if="kind !== 'full'"
        type="button"
        class="btn btn-secondary w-full min-h-12 text-base"
        data-testid="guest-end-signin"
        @click="emit('signIn')"
      >
        {{ $t('guest.end.haveAccount') }}
      </button>
    </div>
  </main>
</template>
