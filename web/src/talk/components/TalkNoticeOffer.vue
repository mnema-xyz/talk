<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Bell } from '@lucide/vue'
import type { Channel } from '../../types/domain'
import { useTalkNoticesStore } from '../../stores/talkNotices'
import { usePermissionsStore } from '../../stores/permissions'
import { usePreferenceSave } from '../../shared/composables/usePreferenceSave'
import { t } from '../../i18n'

const props = defineProps<{ channel: Channel | null }>()

const notices = useTalkNoticesStore()
const permissions = usePermissionsStore()
const pref = usePreferenceSave()
const busy = ref(false)

const visible = computed(() =>
  !!props.channel
  && notices.offerChannelId === props.channel.id
  && notices.canBellChannel(props.channel)
  && !notices.isBelled(props.channel.id)
  && permissions.canIn(props.channel.id, 'connect'),
)

watch(visible, shown => { if (shown) notices.offerSeen() }, { immediate: true })

async function accept() {
  if (!props.channel || busy.value) return
  const id = props.channel.id
  busy.value = true
  try {
    const ok = await pref.run(() => notices.setBell(id, true), t('talkNotice.saveFailed'))
    if (ok) notices.openPanel(id)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div
    v-if="visible"
    role="status"
    data-testid="talk-notice-offer"
    class="w-full max-w-md rounded-xl border border-mnema-border bg-mnema-surface p-4 flex flex-col gap-3.5 text-left"
  >
    <div class="flex items-start gap-3.5">
      <Bell class="w-5 h-5 shrink-0 text-mnema-accent mt-0.5" aria-hidden="true" />
      <div class="min-w-0 flex-1 space-y-0.5">
        <div class="text-base font-semibold leading-snug text-mnema-text">
          {{ $t('talkNotice.offerTitle') }}
        </div>
        <p class="text-sm leading-snug text-mnema-muted">
          {{ $t('talkNotice.bellLabel') }}
        </p>
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        data-testid="talk-notice-offer-accept"
        :disabled="busy"
        class="btn btn-primary min-h-11"
        @click="accept"
      >
        {{ $t('talkNotice.offerAccept') }}
      </button>
      <button
        type="button"
        data-testid="talk-notice-offer-dismiss"
        :disabled="busy"
        class="btn btn-ghost min-h-11"
        @click="notices.declineOffer()"
      >
        {{ $t('talkNotice.offerDismiss') }}
      </button>
    </div>
  </div>
</template>
