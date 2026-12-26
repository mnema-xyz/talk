<script setup lang="ts">
import { computed, ref } from 'vue'
import { Bell, BellRing, Moon } from '@lucide/vue'
import type { Channel } from '../../types/domain'
import { formatQuietTime, useTalkNoticesStore } from '../../stores/talkNotices'
import { usePermissionsStore } from '../../stores/permissions'
import { usePreferenceSave } from '../../shared/composables/usePreferenceSave'
import { openSettings } from '../../shared/lib/settingsDialog'
import SavedIndicator from '../../shared/components/SavedIndicator.vue'
import { focusRing } from './talkButtons'
import { t } from '../../i18n'

const props = defineProps<{ channel: Channel }>()

const notices = useTalkNoticesStore()
const permissions = usePermissionsStore()
const pref = usePreferenceSave()
const busy = ref(false)

const belled = computed(() => notices.isBelled(props.channel.id))
const canConnect = computed(() => permissions.canIn(props.channel.id, 'connect'))
const quietText = computed(() =>
  notices.quietFrom === notices.quietTo
    ? t('talkNotice.quietOff')
    : t('talkNotice.quietSummary', {
        from: formatQuietTime(notices.quietFrom),
        to: formatQuietTime(notices.quietTo),
      }),
)

async function toggleBell() {
  if (busy.value) return
  const next = !belled.value
  if (next && !canConnect.value) return
  busy.value = true
  try {
    await pref.run(() => notices.setBell(props.channel.id, next), t('talkNotice.saveFailed'))
  } finally {
    busy.value = false
  }
}

function openQuietSettings() {
  openSettings('talks')
}
</script>

<template>
  <div data-testid="talk-notice-bar" class="bg-mnema-raised border-b border-mnema-hairline">
    <div class="flex items-center gap-3.5 px-4 py-3">
      <component
        :is="belled ? BellRing : Bell"
        :class="['w-5 h-5 shrink-0', belled ? 'text-mnema-accent' : 'text-mnema-muted']"
        aria-hidden="true"
      />
      <div class="min-w-0 flex-1 text-sm leading-snug text-mnema-text">
        {{ $t('talkNotice.bellLabel') }}
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <SavedIndicator :visible="pref.saved.value" />
        <button
          type="button"
          role="switch"
          data-testid="talk-notice-bell-switch"
          :aria-checked="belled ? 'true' : 'false'"
          :aria-label="$t('talkNotice.bellLabel')"
          :disabled="busy || (!belled && !canConnect)"
          class="switch"
          @click="toggleBell"
        ></button>
      </div>
    </div>

    <div
      v-if="belled"
      data-testid="talk-notice-quiet-strip"
      class="flex flex-wrap items-center gap-2 px-4 py-1 border-t border-mnema-hairline bg-mnema-canvas text-sm text-mnema-muted"
    >
      <Moon class="w-4 h-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1">{{ quietText }}</span>
      <button
        type="button"
        data-testid="talk-notice-quiet-change"
        :class="['inline-flex items-center justify-center min-h-11 px-3 rounded-lg text-sm font-medium text-mnema-mint hover:bg-mnema-hover transition-colors motion-reduce:transition-none', focusRing]"
        @click="openQuietSettings"
      >
        {{ $t('talkNotice.change') }}
      </button>
    </div>
  </div>
</template>
