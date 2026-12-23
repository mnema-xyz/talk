<script setup lang="ts">
import { computed } from 'vue'
import { TriangleAlert, X } from '@lucide/vue'
import { useVoiceStore } from '../../stores/voice'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { useWebRTC } from '../composables/useWebRTC'
import { useUnreadableNotice } from '../composables/useUnreadableNotice'
import { focusRing } from './talkButtons'

// Under the header: what the Talk says about members it cannot hear. Only a
// member who cannot hear most of the others is asked to join again (that is the
// one who is cut off); the notice can be closed, and after one rejoin that did
// not help it only says who does not arrive. A screen reader gets one sentence.
const voiceStore = useVoiceStore()
const { shown, names, canRejoin, spoken, close } = useUnreadableNotice()
const { leaveVoiceChannel, joinVoiceChannel } = useWebRTC()

const text = computed(() => {
  const many = names.value.length > 1
  if (canRejoin.value) return many ? t('talk.unreadableNoticeMany', { count: names.value.length }) : t('talk.unreadableNoticeOne', { name: names.value[0] })
  return many ? t('talk.unreadableNoticePlainMany', { count: names.value.length }) : t('talk.unreadableNoticePlainOne', { name: names.value[0] })
})
// Camera and screen share do not come back by themselves.
const restart = computed(() => {
  const { isCameraOn, isScreenSharing } = voiceStore
  if (isCameraOn && isScreenSharing) return t('talk.unreadableRestartBoth')
  return isCameraOn ? t('talk.unreadableRestartCamera') : isScreenSharing ? t('talk.unreadableRestartScreen') : ''
})

async function joinAgain() {
  const channelId = voiceStore.currentChannelId
  if (!channelId) return
  voiceStore.handleUnreadable(shown.value, { tried: true })
  leaveVoiceChannel()
  await joinVoiceChannel(channelId)
  // A question that was declined or a join that did not start must not leave the member outside without a word.
  if (voiceStore.currentChannelId === channelId) return
  useToastStore().info(t('voice.rejoinFailed'), { duration: 0, action: { label: t('voice.join'), onClick: () => { void joinVoiceChannel(channelId) } } })
}
</script>

<template>
  <template v-if="voiceStore.isConnected">
    <p class="sr-only" role="status" data-testid="talk-unreadable-spoken">{{ spoken }}</p>
    <div
      v-if="shown.length"
      data-testid="talk-unreadable-notice"
      class="mx-4 mt-3 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-mnema-warning/30 bg-mnema-warning/10 p-2.5 text-sm text-mnema-text"
    >
      <TriangleAlert class="h-4 w-4 shrink-0 text-mnema-warning" aria-hidden="true" />
      <div class="min-w-44 flex-1">
        <p>{{ text }}</p>
        <p v-if="canRejoin && restart" data-testid="talk-unreadable-restart" class="mt-0.5 text-xs text-mnema-tertiary">{{ restart }}</p>
      </div>
      <button
        v-if="canRejoin"
        type="button"
        data-testid="talk-unreadable-rejoin"
        :class="['h-8 shrink-0 rounded-md border border-mnema-hairline bg-mnema-surface px-3 text-sm font-medium text-mnema-text transition-colors hover:bg-mnema-hover', focusRing]"
        @click="joinAgain"
      >{{ $t('talk.unreadableRejoin') }}</button>
      <button
        type="button"
        data-testid="talk-unreadable-close"
        :aria-label="$t('common.close')"
        :class="['flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-mnema-tertiary hover:bg-mnema-hover hover:text-mnema-text', focusRing]"
        @click="close"
      ><X class="h-4 w-4" aria-hidden="true" /></button>
    </div>
  </template>
</template>
