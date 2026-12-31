<script setup lang="ts">
// Why no recording runs, above the composer until it is closed.
import { computed } from 'vue'
import type { PropType } from 'vue'
import { MicOff, Volume2, X } from '@lucide/vue'
import { t } from '../../i18n'
import { platform } from '../../shared/lib/platform'
import type { RecordingProblem } from '../lib/voiceRecording'

const props = defineProps({ problem: { type: String as PropType<RecordingProblem>, required: true } })
const emit = defineEmits<{ close: [] }>()

const text = computed(() => ({
  talk: t('voiceRecorder.inTalk'),
  // The desktop app has no browser settings: the system decides there.
  blocked: t(platform.isTrustedDesktop() ? 'voiceRecorder.blockedInApp' : 'voiceRecorder.blocked'),
  missing: t('voiceRecorder.missing'),
  busy: t('voiceRecorder.busy'),
  failed: t('voiceRecorder.failed'),
  empty: t('voiceRecorder.empty')
}[props.problem]))
</script>

<template>
  <div
    role="alert"
    class="mb-2 flex items-center gap-3 rounded-lg border border-mnema-border bg-mnema-elevated py-3 pl-3.5 pr-1.5"
    data-voice-problem
  >
    <Volume2 v-if="problem === 'talk'" class="h-5 w-5 shrink-0 text-mnema-muted" aria-hidden="true" />
    <MicOff v-else class="h-5 w-5 shrink-0 text-mnema-away" aria-hidden="true" />
    <span class="min-w-0 flex-1 wrap-break-word hyphens-auto text-[0.9375rem] leading-[1.3125rem] text-mnema-text">{{ text }}</span>
    <button
      type="button"
      class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-mnema-muted hover:bg-mnema-surface hover:text-mnema-text focus-ring"
      :aria-label="$t('common.close')"
      @click="emit('close')"
    >
      <X class="h-5 w-5" aria-hidden="true" />
    </button>
  </div>
</template>
