<script setup lang="ts">
import type { PropType } from 'vue'
import type { TalkParticipant } from '../../shared/components/presentationTypes'
import type { Channel } from '../../types/domain'
import { computed, watch } from 'vue'
import { Bell, BellRing, MessageSquare, SlidersHorizontal, UserRoundX, Users, Volume2 } from '@lucide/vue'
import { useVoiceStore } from '../../stores/voice'
import { useChatStore } from '../../stores/chat'
import { useAuthStore } from '../../stores/auth'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useTalkNoticesStore } from '../../stores/talkNotices'
import { canConfigureTalk, openTalkSettings } from '../lib/talks'
import TalkParticipants from './TalkParticipants.vue'
import TalkNoticeBar from './TalkNoticeBar.vue'
import TalkNoticeJoinBanner from './TalkNoticeJoinBanner.vue'
import TalkUnreadableNotice from './TalkUnreadableNotice.vue'
import VoiceTimer from './VoiceTimer.vue'
import { headerButton, focusRing } from './talkButtons'
import NavDrawerButton from '../../shared/components/NavDrawerButton.vue'
import { memberListShown, toggleMemberList } from '../../shared/lib/sideColumns'
import ShareLinkButton from '../../shared/components/ShareLinkButton.vue'
import GuestCountChip from '../../shared/components/GuestCountChip.vue'

// The Talk's header: its name, who is there and for how long, and the
// buttons for the Talk's chat, "only participants with video" and the member list.
const props = defineProps({
  channelName: { type: String, default: '' },
  /** The Talk shown, for its leader and settings. */
  channel: { type: Object as PropType<Channel | null>, default: null },
  users: { type: Array as PropType<TalkParticipant[]>, required: true },
  startedAt: { type: String, default: '' },
  narrow: { type: Boolean, default: false },
  connected: { type: Boolean, default: false },
  showChat: { type: Boolean, default: false },
  chatUnread: { type: String, default: '' },
  canJoin: { type: Boolean, default: true },
  /** A screen share or camera is on the stage. */
  onStage: { type: Boolean, default: false }
})
const emit = defineEmits<{ 'update:showChat': [show: boolean]; join: [] }>()

const voiceStore = useVoiceStore()
const chatStore = useChatStore()
const permissions = usePermissionsStore()
const features = useServerFeaturesStore()
const talkNotices = useTalkNoticesStore()
const canSettings = computed(() => features.talksLobby && canConfigureTalk(props.channel, useAuthStore().user?.id, permissions.can('manage_channels')))
const talkGuestCount = computed(() => props.users.filter(user => user.is_guest).length)
const isBelled = computed(() => talkNotices.isBelled(props.channel?.id))
const canBell = computed(() =>
  talkNotices.canBellChannel(props.channel)
  && !!props.channel
  && (isBelled.value || permissions.canIn(props.channel.id, 'connect')),
)
const bellPanelOpen = computed(() => !!props.channel && talkNotices.panelOpenFor === props.channel.id)
const showJoinNotice = computed(() => props.connected && talkNotices.needsJoinNotice(props.channel))

// The bell and the join notice both show the saved settings.
watch(() => canBell.value || showJoinNotice.value, needed => {
  if (needed && !talkNotices.loaded) void talkNotices.load().catch(() => {})
}, { immediate: true })
</script>

<template>
  <div class="shrink-0 z-10 flex flex-col bg-mnema-canvas">
    <header class="narrow-header @container min-h-12 px-4 max-md:pl-1 max-md:pr-2 border-b border-mnema-hairline flex items-center justify-between gap-3">
      <div class="flex flex-1 items-center gap-3 min-w-0">
        <NavDrawerButton />
        <div
          v-if="!narrow"
          class="w-8 h-8 rounded-md bg-mnema-band border border-mnema-mint/30 flex items-center justify-center text-mnema-mint shrink-0"
          aria-hidden="true"
        >
          <Volume2 class="w-4 h-4" />
        </div>
        <div class="flex items-center gap-2 min-w-0">
          <h2 v-full-text class="font-semibold text-base leading-5 text-mnema-text truncate min-w-12">
            {{ channelName || $t('voice.channelFallback') }}
          </h2>
          <!-- Under 22rem (a phone at 125 % zoom) the count steps aside for the buttons; the stage shows everyone. -->
          <TalkParticipants :class="['shrink-0', canBell ? '@max-[26rem]:hidden' : '@max-[22rem]:hidden']" :users="users" :started-at="startedAt" :leader-id="channel?.leader_id ?? ''" />
          <GuestCountChip v-if="channel" :class="canBell ? '@max-[26rem]:hidden' : '@max-[22rem]:hidden'" :channel-id="channel.id" :count="talkGuestCount" />
          <VoiceTimer
            v-if="startedAt && !narrow"
            :since="startedAt"
            data-testid="talk-timer"
            v-tooltip="$t('talk.runningForTip')"
            class="text-xs text-mnema-tertiary shrink-0"
          />
        </div>
      </div>

      <!-- Top Right Actions -->
      <!-- The bell is one button more: on the narrowest phones they all move together so the name stays readable. -->
      <div :class="['flex items-center gap-2 shrink-0', canBell ? 'max-md:gap-1 @max-[23rem]:gap-0.5 @max-[23rem]:[&>button]:w-9' : '']">
        <!-- Reading the Talk without being in it: joining is one click away -->
        <button
          v-if="!connected"
          type="button"
          data-testid="talk-header-join"
          :disabled="!canJoin"
          @click="emit('join')"
          :class="[
            'flex items-center gap-1.5 h-8 max-md:h-11 px-3 rounded-md text-sm font-semibold bg-mnema-accent text-mnema-accent-ink hover:bg-mnema-accent-hover transition-colors motion-reduce:transition-none disabled:opacity-40',
            canBell && !showChat ? '@max-[26rem]:hidden' : '',
            focusRing,
          ]"
        >
          <Volume2 class="w-4 h-4" aria-hidden="true" />
          <span>{{ $t('voice.join') }}</span>
        </button>

        <!-- Under 22rem it would cover the Talk's name beside the join or settings button; the channel's menu has it too. -->
        <ShareLinkButton v-if="channel && channel.type === 'voice'" :channel="channel" scope="talk" :class="(canSettings || !connected) && '@max-[22rem]:hidden'" />
        <!-- The Talk's chat (under the stage), with its unread count while closed -->
        <button
          type="button"
          data-testid="voice-chat-toggle"
          @click="emit('update:showChat', !showChat)"
          :class="headerButton(showChat)"
          v-tooltip.visual="showChat ? $t('talk.closeChat') : $t('talk.openChat')"
          :aria-label="chatUnread ? $t('talk.openChatUnread', { count: chatUnread }) : showChat ? $t('talk.closeChat') : $t('talk.openChat')"
          :aria-pressed="showChat ? 'true' : 'false'"
        >
          <MessageSquare class="w-4 h-4" />
          <span
            v-if="chatUnread"
            data-testid="voice-chat-unread"
            class="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-mnema-danger text-mnema-accent-ink text-[11px] font-bold leading-[18px] text-center tabular-nums ring-2 ring-mnema-canvas"
            aria-hidden="true"
          >{{ chatUnread }}</span>
        </button>

        <button
          v-if="canBell && channel"
          type="button"
          data-testid="talk-notice-button"
          @click="talkNotices.togglePanel(channel.id)"
          :class="headerButton(isBelled)"
          v-tooltip="$t('talkNotice.headerButton')"
          :aria-label="$t('talkNotice.headerButton')"
          :aria-pressed="isBelled ? 'true' : 'false'"
          :aria-expanded="bellPanelOpen ? 'true' : 'false'"
        >
          <component :is="isBelled ? BellRing : Bell" class="w-4 h-4" />
        </button>

        <button
          v-if="canSettings && channel"
          type="button"
          data-testid="talk-settings-button"
          @click="openTalkSettings(channel.id)"
          :class="headerButton(false)"
          v-tooltip="$t('talk.settings')"
          :aria-label="$t('talk.settings')"
        >
          <SlidersHorizontal class="w-4 h-4" />
        </button>

        <!-- Only participants with video (per browser) -->
        <button
          v-if="connected"
          type="button"
          data-testid="hide-no-video"
          @click="voiceStore.toggleHideNoVideo()"
          :class="headerButton(voiceStore.hideNoVideo)"
          v-tooltip="$t('talk.hideNoVideo')"
          :aria-pressed="voiceStore.hideNoVideo ? 'true' : 'false'"
        >
          <UserRoundX class="w-4 h-4" />
        </button>

        <!-- Toggle Member List Sidebar -->
        <button
          type="button"
          @click="toggleMemberList(chatStore)"
          :class="headerButton(memberListShown(chatStore.showMemberList))"
          v-tooltip="$t('members.toggle')"
          :aria-pressed="memberListShown(chatStore.showMemberList) ? 'true' : 'false'"
        >
          <Users class="w-4 h-4" />
        </button>
      </div>
    </header>
    <TalkNoticeBar v-if="canBell && bellPanelOpen && channel" :channel="channel" />
    <!-- In a very low window it waits until the stage is free again: a picture there needs all the height. -->
    <TalkNoticeJoinBanner v-if="showJoinNotice" :class="onStage && '[@media(max-height:28rem)]:hidden'" />
    <TalkUnreadableNotice />
  </div>
</template>
