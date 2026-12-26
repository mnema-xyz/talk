<script setup lang="ts">
import { ref } from 'vue'
import { useTalkNoticesStore } from '../../stores/talkNotices'
import { usePreferenceSave } from '../../shared/composables/usePreferenceSave'
import SavedIndicator from '../../shared/components/SavedIndicator.vue'
import { t } from '../../i18n'

const notices = useTalkNoticesStore()
const pref = usePreferenceSave()
const busy = ref(false)

async function toggleMayBeNamed() {
  if (busy.value) return
  busy.value = true
  try {
    await pref.run(() => notices.setMayBeNamed(!notices.mayBeNamed), t('talkNotice.saveFailed'))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <!-- In a low window it is one line, the switch with its label, so that the stage keeps its room. -->
  <section
    role="status"
    data-testid="talk-notice-join-banner"
    class="px-4 py-4 bg-mnema-raised border-b border-mnema-hairline flex flex-col gap-3.5 [@media(max-height:40rem)]:flex-row [@media(max-height:40rem)]:items-center [@media(max-height:40rem)]:gap-3 [@media(max-height:40rem)]:py-1.5"
  >
    <p class="text-sm leading-relaxed text-mnema-text [@media(max-height:40rem)]:sr-only">
      {{ $t('talkNotice.joinExplain') }}
    </p>
    <div class="flex min-w-0 items-center gap-3.5 rounded-lg border border-mnema-border bg-mnema-canvas px-3.5 py-3 [@media(max-height:40rem)]:flex-1 [@media(max-height:40rem)]:border-0 [@media(max-height:40rem)]:bg-transparent [@media(max-height:40rem)]:p-0">
      <span class="min-w-0 flex-1 text-sm leading-snug text-mnema-text">
        {{ $t('talkNotice.mayBeNamedLabel') }}
      </span>
      <div class="flex items-center gap-2 shrink-0">
        <SavedIndicator :visible="pref.saved.value" />
        <button
          type="button"
          role="switch"
          data-testid="talk-notice-join-switch"
          :aria-checked="notices.mayBeNamed ? 'true' : 'false'"
          :aria-label="$t('talkNotice.mayBeNamedLabel')"
          :disabled="busy"
          class="switch"
          @click="toggleMayBeNamed"
        ></button>
      </div>
    </div>
    <button
      type="button"
      data-testid="talk-notice-join-ack"
      class="btn btn-secondary min-h-11 w-full justify-center [@media(max-height:40rem)]:w-auto [@media(max-height:40rem)]:shrink-0 [@media(max-height:40rem)]:min-h-9"
      @click="notices.acknowledgeJoinNotice()"
    >
      {{ $t('talkNotice.gotIt') }}
    </button>
  </section>
</template>
