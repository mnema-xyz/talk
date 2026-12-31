<script setup lang="ts">
// A voice message on the guests' page: the members' player without the text.
// Loaded only when a message has one.
import { inject } from 'vue'
import { deGuestVoice, enGuestVoice } from 'virtual:guest-voice-locales'
import VoiceMessage from '../../shared/components/VoiceMessage.vue'
import type { VoiceFile } from '../../shared/lib/voiceMessage'
import type { GuestchatFile } from '../../types/rest'
import { addGuestTexts } from '../lib/guestI18n'
import { GUEST_TALK } from '../lib/guestTalkKey'

addGuestTexts('de', deGuestVoice)
addGuestTexts('en', enGuestVoice)

defineProps<{ file: GuestchatFile; voice: VoiceFile }>()
const talk = inject(GUEST_TALK, () => '')
</script>

<template>
  <div class="w-full" data-testid="guest-voice">
    <VoiceMessage :attachment="{ url: file.url, is_deleted: false }" :voice="voice" :talk="talk()" />
  </div>
</template>
