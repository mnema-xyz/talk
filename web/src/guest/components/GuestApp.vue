<script setup lang="ts">
// Standalone guest experience behind /j/{code}. Composes the Door, Mic/InApp
// prompts, Talk/Chat/Forum views, End screens and lazy LegalModal without
// loading the members' app; the call is loaded when somebody hops into a Talk.
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import type { GuestMe, GuestchatMessage } from '../../types/rest'
import { guestCodeFromPath } from '../../shared/lib/guestPath'
import { talkPath, textPath } from '../../shared/lib/routePaths'
import { createGuestApi, type GuestApi } from '../lib/guestApi'
import type { GuestLiveClient } from '../lib/guestLive'
import type { GuestCallClient } from '../lib/guestCall'
import { useGuestDoor, type SolveFn } from '../composables/useGuestDoor'
import { useGuestMembership } from '../composables/useGuestMembership'
import { handOverCall, useGuestVisit } from '../composables/useGuestVisit'
import GuestBrand from './GuestBrand.vue'
import GuestDoor from './GuestDoor.vue'
import GuestWait from './GuestWait.vue'
import GuestEndScreen from './GuestEndScreen.vue'
import GuestMicPrompt from './GuestMicPrompt.vue'
import GuestInAppHint from './GuestInAppHint.vue'
import GuestChatView from './GuestChatView.vue'
import GuestForumView from './GuestForumView.vue'
import GuestTalkView from './GuestTalkView.vue'
import GuestMembership from './GuestMembership.vue'
import GuestSignup from './GuestSignup.vue'
import GuestMemberDone from './GuestMemberDone.vue'
import GuestLegalHost from './GuestLegalHost.vue'

const props = defineProps<{
  initialCode?: string | undefined
  apiClient?: GuestApi | undefined
  liveFactory?: ((me: GuestMe) => GuestLiveClient) | undefined
  callFactory?: (() => GuestCallClient) | undefined
  solveFn?: SolveFn | undefined
  themeOverride?: 'dark' | 'light' | '' | undefined
  /** Opens the members' app, at an address of it. */
  onSignIn?: ((path: string) => void) | undefined
}>()

const code = props.initialCode ?? guestCodeFromPath(typeof window !== 'undefined' ? window.location.pathname : '')
const api = props.apiClient ?? createGuestApi()
const door = useGuestDoor({ code, api, ...(props.solveFn ? { solve: props.solveFn } : {}) })
const showPrivacy = shallowRef(false)

function openMembersApp(path = '/'): void {
  if (props.onSignIn) props.onSignIn(path)
  else window.location.assign(path)
}

// How the sound was when they signed up, for the way back into the Talk. Taken before the server ends the visit.
let sound = { muted: true, deafened: false }
const membership = useGuestMembership({
  api, me: door.me,
  onMember: () => visit.stop()
})
const { step } = membership

const visit = useGuestVisit({
  api, door,
  liveFactory: props.liveFactory,
  callFactory: props.callFactory,
  // In another tab of this browser: that account is signed in here too.
  onSignedUp: () => { if (!membership.signedUpHere()) openMembersApp() }
})
const { messages: messagesState, talk: talkState, liveStatus, loadFailed } = visit

// Document title NEVER contains the link code, only the community name or product name.
watch(() => door.communityName.value, name => {
  if (typeof document !== 'undefined') document.title = name || 'Mnema Talk'
}, { immediate: true })

watch(() => door.phase.value, phase => {
  membership.reset()
  if (phase === 'inside' && door.me.value) visit.start(door.me.value)
  else visit.stop()
})

function signUp(username: string, password: string): Promise<void> {
  const talk = visit.talk.value
  if (talk) sound = { muted: talk.muted.value, deafened: talk.deafened.value }
  return membership.signUp(username, password)
}

async function goBackAsMember(): Promise<void> {
  const me = door.me.value
  if (!me) { openMembersApp(); return }
  const channel = { id: me.channel_id }
  if (me.place.scope === 'talk') await handOverCall(me, sound)
  openMembersApp(me.place.scope === 'talk' ? talkPath(channel) : textPath(channel, { threadId: me.post_id }))
}

const lastScope = computed(() => door.me.value?.place.scope ?? door.checkAnswer.value?.place?.scope ?? 'talk')

async function handleSend(text: string, done: (ok: boolean) => void): Promise<void> {
  const ok = await messagesState.value?.send(text)
  done(ok === true)
}

function handleLoadOlder(): void { void messagesState.value?.loadOlder() }
function handleReply(msg: GuestchatMessage): void {
  if (messagesState.value) messagesState.value.replyTo.value = msg
}
function handleCancelReply(): void {
  if (messagesState.value) messagesState.value.replyTo.value = null
}
function handleEdit(id: string, text: string): void { void messagesState.value?.edit(id, text) }
function handleDelete(id: string): void { void messagesState.value?.remove(id) }
function handleReact(id: string, emoji: string): void { void messagesState.value?.toggleReaction(id, emoji) }
function handleTyping(): void { messagesState.value?.notifyTyping() }

async function handleLeave(): Promise<void> {
  visit.stop()
  await door.leaveVisit()
}

onMounted(() => { void door.start() })
onBeforeUnmount(() => {
  visit.stop()
  membership.dispose()
  door.dispose()
})
</script>

<template>
  <div
    class="guest-surface h-full w-full overflow-y-auto"
    :data-guest-theme="themeOverride || undefined"
    data-testid="guest-app"
  >
    <div
      v-if="door.phase.value === 'loading'"
      class="h-full flex flex-col items-center justify-center gap-4"
      role="status"
      aria-live="polite"
      data-testid="guest-loading"
    >
      <GuestBrand />
      <span class="text-sm text-mnema-tertiary">{{ $t('guest.door.checking') }}</span>
    </div>

    <GuestMemberDone
      v-else-if="step === 'done' && door.me.value"
      :name="door.me.value.name"
      :community-name="door.communityName.value"
      :scope="door.me.value.place.scope"
      @back="goBackAsMember"
    />

    <GuestDoor
      v-else-if="door.phase.value === 'door' || door.phase.value === 'resume'"
      :resume="door.phase.value === 'resume' ? door.me.value : null"
      :community-name="door.communityName.value"
      :check-status="door.checkStatus.value"
      :check-answer="door.checkAnswer.value"
      :name="door.name.value"
      :accepted="door.accepted.value"
      :entering="door.entering.value"
      :error-msg="door.doorError.value"
      @update:name="door.name.value = $event"
      @update:accepted="door.accepted.value = $event"
      @submit="door.submitEnter()"
      @continue="door.continueVisit()"
      @start-new="door.startNew()"
      @open-privacy="showPrivacy = true"
      @sign-in="openMembersApp()"
    />

    <GuestWait v-else-if="door.phase.value === 'waiting'" :name="door.name.value" @cancel="door.start()" />

    <GuestEndScreen
      v-else-if="door.phase.value === 'ended' && door.endKind.value"
      :kind="door.endKind.value"
      :scope="lastScope"
      @retry="door.start()"
      @sign-in="openMembersApp()"
    />

    <main
      v-else-if="door.phase.value === 'inside' && !messagesState"
      class="h-full flex flex-col items-center justify-center gap-4 px-5 text-center"
      data-testid="guest-talk-loading"
    >
      <GuestBrand />
      <p :role="loadFailed ? 'alert' : 'status'" class="text-sm text-mnema-tertiary">{{ $t(loadFailed ? 'guest.talk.loadFailed' : 'guest.talk.loading') }}</p>
      <button v-if="loadFailed && door.me.value" type="button" class="btn btn-secondary min-h-11" @click="visit.start(door.me.value)">
        {{ $t('guest.end.tryAgain') }}
      </button>
    </main>

    <!-- The visit goes on behind the form: nothing of it is taken down. -->
    <GuestSignup
      v-else-if="door.phase.value === 'inside' && door.me.value && step === 'form'"
      :id="door.me.value.id"
      :name="door.me.value.name"
      :in-talk="talkState?.seated.value === true"
      :saving="membership.saving.value"
      :error="membership.error.value"
      @submit="signUp"
      @stay="membership.stayGuest()"
    />

    <template v-else-if="door.phase.value === 'inside' && door.me.value && messagesState">
      <template v-if="door.me.value.place.scope === 'talk' && talkState">
        <GuestInAppHint
          v-if="talkState.gate.value === 'in_app'"
          @listen-only="talkState.chooseListenOnly()"
        />
        <GuestMicPrompt
          v-else-if="talkState.gate.value === 'mic'"
          :mic-state="talkState.micState.value"
          @allow="talkState.requestMic()"
          @listen-only="talkState.chooseListenOnly()"
        />
        <GuestTalkView
          v-else
          :me="door.me.value"
          :community-name="door.communityName.value"
          :participants="talkState.participants.value"
          :elapsed-label="talkState.elapsedLabel.value"
          :mic-state="talkState.micState.value"
          :muted="talkState.muted.value"
          :deafened="talkState.deafened.value"
          :can-speak="talkState.canSpeak.value"
          :voice-notice="talkState.voiceNotice.value"
          :sound-blocked="talkState.soundBlocked.value"
          :seated="talkState.seated.value"
          :seat-loss="talkState.lost.value"
          :messages="messagesState.messages.value"
          :can-write="messagesState.canWrite.value"
          :can-react="messagesState.canReact.value"
          :locked="messagesState.locked.value"
          :has-more="messagesState.hasMore.value"
          :loading-older="messagesState.loadingOlder.value"
          :sending="messagesState.sending.value"
          :reply-to="messagesState.replyTo.value"
          :typing-list="messagesState.typingList.value"
          :error-msg="messagesState.error.value"
          :live-status="liveStatus"
          @toggle-mute="talkState.toggleMute()"
          @toggle-deafen="talkState.toggleDeafen()"
          @rejoin="talkState.rejoin()"
          @resume-sound="talkState.resumeSound()"
          @leave="handleLeave"
          @load-older="handleLoadOlder"
          @reply="handleReply"
          @cancel-reply="handleCancelReply"
          @send="handleSend"
          @edit="handleEdit"
          @delete="handleDelete"
          @react="handleReact"
          @typing="handleTyping"
        >
          <template #membership="{ card }">
            <GuestMembership
              :card="card"
              :membership="door.me.value.membership"
              :later="membership.later.value"
              :asking="membership.asking.value"
              :error="membership.error.value"
              @ask="membership.ask()"
              @become="membership.openForm()"
              @not-now="membership.notNow()"
            />
          </template>
        </GuestTalkView>
      </template>

      <GuestForumView
        v-else-if="door.me.value.place.scope === 'post'"
        :me="door.me.value"
        :messages="messagesState.messages.value"
        :can-write="messagesState.canWrite.value"
        :can-react="messagesState.canReact.value"
        :locked="messagesState.locked.value"
        :has-more="messagesState.hasMore.value"
        :loading-older="messagesState.loadingOlder.value"
        :sending="messagesState.sending.value"
        :reply-to="messagesState.replyTo.value"
        :error-msg="messagesState.error.value"
        :live-status="liveStatus"
        @leave="handleLeave"
        @load-older="handleLoadOlder"
        @reply="handleReply"
        @cancel-reply="handleCancelReply"
        @send="handleSend"
        @edit="handleEdit"
        @delete="handleDelete"
        @react="handleReact"
      >
        <template #membership>
          <GuestMembership
            :membership="door.me.value.membership"
            :later="membership.later.value"
            :asking="membership.asking.value"
            :error="membership.error.value"
            @ask="membership.ask()"
            @become="membership.openForm()"
            @not-now="membership.notNow()"
          />
        </template>
      </GuestForumView>

      <GuestChatView
        v-else
        :me="door.me.value"
        :messages="messagesState.messages.value"
        :can-write="messagesState.canWrite.value"
        :can-react="messagesState.canReact.value"
        :locked="messagesState.locked.value"
        :has-more="messagesState.hasMore.value"
        :loading-older="messagesState.loadingOlder.value"
        :sending="messagesState.sending.value"
        :reply-to="messagesState.replyTo.value"
        :typing-list="messagesState.typingList.value"
        :error-msg="messagesState.error.value"
        :live-status="liveStatus"
        @leave="handleLeave"
        @load-older="handleLoadOlder"
        @reply="handleReply"
        @cancel-reply="handleCancelReply"
        @send="handleSend"
        @edit="handleEdit"
        @delete="handleDelete"
        @react="handleReact"
        @typing="handleTyping"
      >
        <template #membership>
          <GuestMembership
            :membership="door.me.value.membership"
            :later="membership.later.value"
            :asking="membership.asking.value"
            :error="membership.error.value"
            @ask="membership.ask()"
            @become="membership.openForm()"
            @not-now="membership.notNow()"
          />
        </template>
      </GuestChatView>
    </template>

    <GuestLegalHost v-if="showPrivacy" @close="showPrivacy = false" />
  </div>
</template>
