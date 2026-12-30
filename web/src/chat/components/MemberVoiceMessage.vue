<script setup lang="ts">
// A voice message on the members' page: the player, told which Talk the member
// is in, with the text under it.
import type { PropType } from 'vue'
import VoiceMessage from '../../shared/components/VoiceMessage.vue'
import VoiceText from './VoiceText.vue'
import type { VoiceFile } from '../../shared/lib/voiceMessage'
import { useVoiceStore } from '../../stores/voice'
import type { MediaAttachment, Message } from '../../types/domain'

defineProps({
  attachment: { type: Object as PropType<MediaAttachment>, required: true },
  voice: { type: Object as PropType<VoiceFile>, required: true },
  message: { type: Object as PropType<Message>, default: undefined }
})

const voiceStore = useVoiceStore()
</script>

<template>
  <VoiceMessage v-slot="{ gone }" :attachment="attachment" :voice="voice" :talk="voiceStore.currentChannelId ?? ''">
    <VoiceText v-if="message" :media-id="attachment.id" :message="message" :gone="gone" />
  </VoiceMessage>
</template>
