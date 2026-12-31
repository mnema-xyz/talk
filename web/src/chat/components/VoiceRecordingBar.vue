<script setup lang="ts">
// The running recording, in the place of the composer's field: throw it away,
// the time, how loud it is, and stop.
import { computed } from 'vue'
import type { PropType } from 'vue'
import { Square, Trash2 } from '@lucide/vue'
import { formatClock } from '../../shared/lib/clock'
import { t } from '../../i18n'
import { RECORDING_LIMIT_MS, RECORDING_WARN_SECONDS } from '../lib/voiceRecording'

/** The stop button lies where the microphone was: the tap that started must not end it. */
const SAME_TAP_MS = 300

const props = defineProps({
  elapsedMs: { type: Number, required: true },
  bars: { type: Array as PropType<number[]>, required: true }
})
const emit = defineEmits<{ stop: []; discard: [] }>()

const left = computed(() => Math.ceil((RECORDING_LIMIT_MS - props.elapsedMs) / 1000))
const warning = computed(() => (left.value <= RECORDING_WARN_SECONDS ? t('voiceRecorder.endsSoon', { count: left.value }) : ''))

function stop() {
  if (props.elapsedMs >= SAME_TAP_MS) emit('stop')
}
</script>

<template>
  <div class="select-none border border-mnema-border bg-mnema-elevated p-2.5" data-voice-recording @contextmenu.prevent>
    <p v-if="warning" class="px-1.5 pt-0.5 pb-2.5 text-sm text-mnema-away" data-voice-warning>{{ warning }}</p>
    <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      <button
        type="button"
        class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mnema-surface text-mnema-body-ink hover:bg-mnema-hover hover:text-mnema-text focus-ring"
        :aria-label="$t('voiceRecorder.delete')"
        v-tooltip="$t('voiceRecorder.delete')"
        data-voice-discard
        @click="emit('discard')"
      >
        <Trash2 class="h-5 w-5" aria-hidden="true" />
      </button>
      <span class="h-2.5 w-2.5 shrink-0 rounded-full bg-mnema-danger" aria-hidden="true" />
      <span class="shrink-0 font-mono text-[0.9375rem] font-medium tabular-nums text-mnema-text" data-voice-time>{{ formatClock(elapsedMs / 1000) }}</span>
      <!-- Too narrow for one line (large text): the bars go above and get the whole width. -->
      <div class="flex h-8 min-w-0 max-w-80 flex-1 items-center justify-between overflow-hidden @max-[17rem]:-order-1 @max-[17rem]:max-w-none @max-[17rem]:basis-full" aria-hidden="true">
        <span v-for="(height, i) in bars" :key="i" class="w-[3px] shrink-0 rounded-sm bg-mnema-danger" :style="{ height: `${height}px` }" />
      </div>
      <button
        type="button"
        class="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mnema-danger text-mnema-accent-ink hover:brightness-110 focus-ring"
        :aria-label="$t('voiceRecorder.stop')"
        v-tooltip="$t('voiceRecorder.stop')"
        data-voice-stop
        @click="stop"
      >
        <Square class="h-5 w-5" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
