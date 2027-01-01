<script setup lang="ts">
import { messageText } from '../../shared/lib/textLength'
import type { PropType } from 'vue'
import type { DraftReply } from '../lib/drafts'
import type { ContextMenuItem } from '../../shared/components/menuTypes'
import { computed, ref, watch } from 'vue'
import { ArrowUp, ChartNoAxesColumn, ChevronDown, CalendarClock, Mic, Paperclip, Users } from '@lucide/vue'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { usePermissionsStore } from '../../stores/permissions'
import type { ComposerHint, SlowRule } from '../composables/useComposerLimits'
import { openLater } from '../lib/laterDialog'
import { t } from '../../i18n'
import ContextMenu from '../../shared/components/ContextMenu.vue'
import ReplyComposerBar from './ReplyComposerBar.vue'
import AttachmentTray from './AttachmentTray.vue'
import EmojiButton from '../../shared/components/EmojiButton.vue'
import MarkdownHelp from '../../shared/components/MarkdownHelp.vue'
import MentionSuggestions from './MentionSuggestions.vue'
import SlashSuggestions from './SlashSuggestions.vue'
import SlashCommandBar from './SlashCommandBar.vue'
import PollDialog from './PollDialog.vue'
import LifetimeButton from './LifetimeButton.vue'
import ComposerLeadTools from './ComposerLeadTools.vue'
import RoundForm from './RoundForm.vue'
import RoundSheet from './RoundSheet.vue'
import RoundWaiting from './RoundWaiting.vue'
import { useRoundAsk } from '../composables/useRoundAsk'
import ComposerVoice from './ComposerVoice.vue'
import VoiceProblem from './VoiceProblem.vue'
import VoiceRecordButton from './VoiceRecordButton.vue'
import { useVoiceRecorder } from '../composables/useVoiceRecorder'
import { useLifetimeStore } from '../../stores/lifetime'
import { lifetimeLabel } from '../../shared/lib/lifetime'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'
import { useDraftModel } from '../composables/useDraftModel'
import { useAutoGrow } from '../composables/useAutoGrow'
import { useFieldFirst } from '../composables/useFieldFirst'
import { useComposerFiles } from '../composables/useComposerFiles'
import { useLateHold } from '../composables/useLateHold'
import { useAttachmentTray } from '../composables/useAttachmentTray'
import { useComposerAssist } from '../composables/useComposerAssist'
import { useSlashCommands } from '../composables/useSlashCommands'
import { handleComposerKeydown } from '../composables/useComposerKeys'
import PopTransition from '../../shared/components/PopTransition.vue'

// The message composer: text with @mention and slash-command suggestions,
// attachments, emoji and the reply bar. Sending and uploading are the chat's.
const props = defineProps({
  modelValue: { type: String, required: true },
  replyingTo: { type: Object as PropType<DraftReply | null>, default: null },
  canSend: { type: Boolean, default: false },
  canAttach: { type: Boolean, default: false },
  placeholder: { type: String, default: '' },
  sending: { type: Boolean, default: false },
  // The channel on screen is not the one the page's address names yet: the member can type, and nothing goes anywhere.
  held: { type: Boolean, default: false },
  typingText: { type: String, default: '' },
  // What limits writing right now (slow mode wait, message length); null when nothing does.
  limit: { type: Object as PropType<ComposerHint | null>, default: null }
})
const emit = defineEmits<{ 'update:modelValue': [text: string]; send: []; 'cancel-reply': []; 'arrow-up': [event: KeyboardEvent]; posted: [channelId?: string, slow?: SlowRule]; refused: [error: unknown] }>()

const chatStore = useChatStore()
// Where everything of this composer goes: files, recordings, commands, polls, rounds. Null while there is no such place.
const place = computed(() => (props.held ? null : chatStore.activeChannel))
const busy = computed(() => props.sending || props.held)
// Enter does nothing while the field waits: after a moment the line under it says so.
const waitsLong = useLateHold(() => props.held)
const features = useServerFeaturesStore()
// The lifetime chosen for this conversation; the line under the composer says what it does and what it does not.
const lifetimes = useLifetimeStore()
const lifetime = computed(() => lifetimes.forChannel(place.value?.id))
const permissions = usePermissionsStore()
// The upload limit is told before a file is picked, not after it was refused.
const uploadLabel = computed(() => (isCompact.value ? t('chat.moreActions') : permissions.maxUploadMb ? t('chat.uploadMax', { size: permissions.maxUploadMb }) : t('chat.upload')))
const text = useDraftModel(() => props.modelValue, value => emit('update:modelValue', value))

const fileInput = ref<HTMLInputElement | null>(null)
const textAreaEl = ref<HTMLTextAreaElement | null>(null)
const assist = useComposerAssist(textAreaEl, text)
const { multiline } = useAutoGrow(textAreaEl, text)
// Files wait in the tray and go out with the message; nothing is sent by attaching.
const tray = useAttachmentTray(() => (place.value ? { slot: place.value.id, channelId: place.value.id } : null))
const { attachFiles, onPaste, onPick, takeWaiting } = useComposerFiles({ add: tray.add, canAttach: () => props.canAttach, busy: () => props.sending, held: () => props.held })
// A voice message is recorded where the field is, and only while nothing is typed or attached.
const voice = useVoiceRecorder(
  () => (place.value ? { slot: place.value.id, channelId: place.value.id, parentId: null } : null),
  () => props.canSend && props.canAttach
)
const nothingToSend = computed(() => !messageText(text.value) && !tray.count.value)
// The microphone comes where the send button was: a press meant for that one may still be on its way.
const afterText = ref(false)
watch(nothingToSend, () => { afterText.value = true }, { flush: 'sync' })
// While buttons take each other's place none takes a press, and none looks as if it did.
const swapping = computed(() => (voice.settled.value ? '' : '[&_button]:opacity-50'))
function onVoiceSent() {
  emit('cancel-reply')
  emit('posted')
  if (chatStore.hasMoreAfter) void chatStore.jumpToLatest()
}
const pollOpen = ref(false)
const rounds = useRoundAsk({ channel: () => place.value, canSend: () => props.canSend, onAsked: (id, slow) => emit('posted', id, slow) })
const slash = useSlashCommands(text, () => place.value?.id, command => { if (command.name === 'whosin') rounds.openForm(); else pollOpen.value = true })
// "Send later" sits in a small menu next to the send button.
const laterButton = ref<HTMLElement | null>(null)
const laterMenuOpen = ref(false)
const laterEnabled = computed(() => features.has('messages.scheduled') && props.canSend)
const laterItem = computed<ContextMenuItem>(() => ({
  label: t('later.sendLater'),
  icon: CalendarClock,
  action: () => {
    const channel = place.value
    if (!channel || !messageText(text.value)) return
    openLater({
      kind: 'schedule', channelId: channel.id, content: messageText(text.value), replyToId: props.replyingTo?.id ?? null,
      onScheduled: () => { emit('update:modelValue', ''); emit('cancel-reply') }
    })
  }
}))
const laterItems = computed(() => [laterItem.value])
// A scheduled message is text only: files go out at once, with the message.
const canScheduleLater = computed(() => !!messageText(text.value) && !tray.count.value)

// On a phone the composer has room for the text: file, poll and "send later"
// share the one "+" button instead of three buttons of their own.
const { isCompact } = useCompactLayout()
const plusItems = computed<ContextMenuItem[]>(() => [
  ...(rounds.offered.value ? [{ label: t('round.title'), icon: Users, disabled: busy.value, action: rounds.openForm }] : []),
  ...(props.canAttach ? [{ label: t('chat.upload'), icon: Paperclip, disabled: busy.value, action: () => fileInput.value?.click() }] : []),
  ...(props.canSend ? [{ label: t('poll.create'), icon: ChartNoAxesColumn, disabled: busy.value, action: () => { pollOpen.value = true } }] : []),
  ...(laterEnabled.value ? [{ ...laterItem.value, disabled: !canScheduleLater.value || busy.value }] : []),
  ...(voice.needsNewerIos.value ? [{ label: t('voiceRecorder.needsNewerIos'), icon: Mic, disabled: true, note: true }] : [])
])
// One combobox, two lists: the textarea points at whichever is open.
const slashOpen = computed(() => slash.open.value && props.canSend)
const listboxId = computed(() => (slashOpen.value ? 'chat-slash' : assist.open.value ? 'chat-mentions' : undefined))
const activeOptionId = computed(() => (slashOpen.value ? `chat-slash-${slash.active.value}` : assist.open.value ? `chat-mentions-${assist.active.value}` : undefined))
const hasPlus = computed(() => (isCompact.value ? plusItems.value.length > 0 : props.canAttach))
// In a narrow composer the field takes the first row and the tools the second;
// "+" and poll then follow the field in the DOM too.
const row = ref<HTMLElement | null>(null)
const fieldFirst = useFieldFirst(row, textAreaEl)
const leadTools = computed(() => ({ hasPlus: hasPlus.value, compact: isCompact.value, canSend: props.canSend, sending: busy.value, uploadLabel: uploadLabel.value, plusItems: plusItems.value, rounds: rounds.offered.value, roundOpen: rounds.formOpen.value, roundAgain: rounds.again.value }))
// The form and the seconds to undo take the focus with them when they go: back to where they came from.
watch([rounds.formOpen, rounds.waiting], () => {
  if (document.activeElement !== document.body) return
  // A recording or its preview stands in the place of the tools.
  const back = voice.open.value ? '[data-voice-stop], [data-voice-listen]' : '[data-round-button], [data-testid="composer-plus"]'
  row.value?.parentElement?.querySelector<HTMLElement>(back)?.focus()
}, { flush: 'post' })
const toggleRound = () => (rounds.formOpen.value ? rounds.closeForm() : rounds.openForm())
defineExpose({ textArea: textAreaEl, tray, attachFiles, takeWaitingFiles: takeWaiting, focus: () => textAreaEl.value?.focus() })

function handleComposerInput() {
  if (place.value && text.value.trim()) chatStore.sendTyping(place.value.id)
}

function handleKeyDown(e: KeyboardEvent) {
  handleComposerKeydown(e, { consumers: [slash.onKeydown, assist.onKeydown, k => tray.onKeydown(k, text.value)], replying: () => !!props.replyingTo, cancelReply: () => emit('cancel-reply'), send: () => emit('send'), arrowUp: e => emit('arrow-up', e) })
}
</script>

<template>
  <!-- A container: on a narrow screen the field takes the first row and the tools the second -->
  <div class="@container px-4 max-md:px-2 pb-1 shrink-0" data-testid="chat-composer">
    <SlashCommandBar
      v-if="slash.picked.value && canSend"
      :command="slash.picked.value"
      :values="slash.values"
      :running="slash.running.value"
      @set="(name, value) => (slash.values[name] = value)"
      @run="slash.run()"
      @cancel="slash.cancel(); textAreaEl?.focus()"
    />
    <VoiceProblem v-if="voice.problem.value" :problem="voice.problem.value" @close="voice.dismiss" />
    <RoundWaiting v-if="rounds.offered.value" :choice="rounds.waiting.value" @undo="rounds.undoAsk" />
    <ReplyComposerBar v-if="replyingTo" :target="replyingTo" @cancel="emit('cancel-reply')" />
    <AttachmentTray :items="tray.items.value" @remove="tray.remove" @retry="tray.retry" @view="tray.view" />
    <ComposerVoice
      v-if="place && (voice.offered.value || voice.open.value)"
      v-bind="voice.guards.value"
      :class="swapping"
      :waiting="!voice.settled.value"
      :joined="!!replyingTo || tray.count.value > 0"
      :slot-key="place.id"
      :reply-to-id="replyingTo?.id ?? null"
      :locked="canSend && canAttach ? '' : canSend ? $t('chat.noAttach') : placeholder"
      :hold="!!limit?.blocks"
      @sent="onVoiceSent"
      @refused="emit('refused', $event)"
    />
    <div
      v-show="!voice.open.value"
      v-bind="voice.guards.value"
      ref="row"
      :class="[
        'relative min-h-[52px] bg-mnema-elevated border border-mnema-border pl-2 pr-2.5 py-2.5 max-md:py-1 max-md:pr-1 flex @max-[32rem]:flex-wrap gap-1 sm:gap-2 shadow-xs field-focus-within transition',
        multiline ? 'items-end' : 'items-center',
        replyingTo || tray.count.value ? 'rounded-b-lg' : 'rounded-lg',
        swapping
      ]"
    >
      <PopTransition>
        <SlashSuggestions
          v-if="slashOpen"
          id="chat-slash"
          :items="slash.suggestions.value"
          :active="slash.active.value"
          @pick="slash.pick"
          @hover="slash.active.value = $event"
        />
      </PopTransition>
      <PopTransition>
        <MentionSuggestions
          v-if="assist.open.value"
          id="chat-mentions"
          :items="assist.suggestions.value"
          :active="assist.active.value"
          @pick="assist.pick"
          @hover="assist.active.value = $event"
        />
      </PopTransition>

      <!-- Hidden File Input -->
      <input
        ref="fileInput"
        type="file"
        class="hidden"
        multiple
        @change="onPick"
      />

      <!-- File and poll, in front of the field on one row -->
      <ComposerLeadTools v-if="!fieldFirst" v-bind="leadTools" @upload="fileInput?.click()" @poll="pollOpen = true" @round="toggleRound" @round-again="rounds.askAgain" />

      <!-- Text Input -->
      <textarea
        ref="textAreaEl"
        data-bare
        data-composer-input
        v-model="text"
        @keydown="handleKeyDown"
        @paste="onPaste"
        @input="handleComposerInput(); assist.onInput(); slash.onInput()"
        @click="assist.onInput"
        @keyup.left="assist.onInput"
        @keyup.right="assist.onInput"
        @blur="assist.close(); slash.close()"
        aria-autocomplete="list"
        :aria-controls="listboxId"
        :aria-activedescendant="activeOptionId"
        :placeholder="placeholder"
        :disabled="!canSend"
        :aria-label="placeholder"
        rows="1"
        class="bg-transparent flex-1 min-w-0 @max-[32rem]:basis-full @max-[32rem]:order-first @max-[32rem]:px-1 @max-[32rem]:pt-2 resize-none outline-hidden text-message py-0.5 text-mnema-text placeholder-mnema-tertiary"
      ></textarea>

      <!-- File and poll, after the field when it has a row of its own -->
      <ComposerLeadTools v-if="fieldFirst" v-bind="leadTools" @upload="fileInput?.click()" @poll="pollOpen = true" @round="toggleRound" @round-again="rounds.askAgain" />

      <MarkdownHelp :disabled="!canSend" @insert="assist.insertText" />

      <EmojiButton :disabled="busy || !canSend" @pick="assist.insertText" />

      <LifetimeButton v-if="place && canSend" :memory-key="place.id" :disabled="busy" />

      <!-- With nothing to send, the microphone; else the send button -->
      <VoiceRecordButton
        v-if="voice.offered.value && nothingToSend"
        class="@max-[32rem]:ml-auto"
        :busy="voice.asking.value"
        :in-talk="voice.inTalk.value"
        :elsewhere="voice.elsewhere.value"
        :after-send="afterText"
        :waiting="!voice.settled.value"
        @start="voice.start"
        @release="voice.release"
      />
      <button
        v-else
        @click="emit('send')"
        :disabled="!canSend || nothingToSend || busy || !!limit?.blocks"
        class="btn btn-primary focus-ring w-8 h-8 max-md:w-11 max-md:h-11 @max-[32rem]:ml-auto flex items-center justify-center shrink-0 disabled:bg-mnema-surface disabled:text-mnema-tertiary p-0"
        v-tooltip="$t('chat.send')"
      >
        <ArrowUp class="w-4 h-4" />
      </button>

      <!-- Send later -->
      <template v-if="laterEnabled && !isCompact && !(voice.offered.value && nothingToSend)">
        <button
          ref="laterButton"
          type="button"
          data-testid="send-later-button"
          :disabled="!canScheduleLater || busy"
          class="focus-ring -ml-1 w-5 h-8 flex items-center justify-center shrink-0 rounded-md text-mnema-tertiary hover:text-mnema-text hover:bg-mnema-surface transition disabled:opacity-50"
          aria-haspopup="menu"
          :aria-expanded="laterMenuOpen ? 'true' : 'false'"
          :aria-label="$t('later.sendOptions')"
          v-tooltip="$t('later.sendOptions')"
          @click="laterMenuOpen = !laterMenuOpen"
        >
          <ChevronDown class="w-4 h-4" />
        </button>
        <ContextMenu v-model="laterMenuOpen" :anchor="laterButton" :items="laterItems" :aria-label="$t('later.sendOptions')" />
      </template>
    </div>

    <PollDialog
      v-if="pollOpen && place"
      :channel-id="place.id"
      @posted="emit('posted')"
      @close="pollOpen = false; textAreaEl?.focus()"
    />

    <RoundSheet v-if="rounds.formOpen.value" :anchor="row" @close="rounds.closeForm">
      <RoundForm v-model:draft="rounds.draft" :talks="rounds.talks.value" :busy="rounds.busy.value" :error="rounds.error.value" @ask="rounds.submit" />
    </RoundSheet>

    <!-- What a lifetime does and does not do: the whole line, wrapping on a narrow screen -->
    <p v-if="lifetime" class="px-1 pt-1 text-xs text-mnema-tertiary" data-testid="lifetime-help">{{ $t('lifetime.help', { time: lifetimeLabel(lifetime) }) }}</p>
    <!-- Who is typing (keeps its height so the layout doesn't jump) -->
    <div class="min-h-5 px-1 pt-0.5 flex flex-wrap items-center justify-between gap-x-3 text-xs text-mnema-tertiary">
      <span class="truncate" role="status" aria-live="polite" data-testid="typing-indicator">{{ waitsLong ? $t('chat.cannotSendYet') : typingText }}</span>
      <span
        v-if="limit"
        :class="['ml-auto min-w-0 wrap-break-word text-right tabular-nums', limit.tone === 'warn' ? 'text-mnema-danger' : 'text-mnema-muted']"
        data-testid="composer-limit"
      >{{ limit.text }}</span>
    </div>
  </div>
</template>
