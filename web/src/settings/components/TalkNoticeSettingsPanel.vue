<script setup lang="ts">
// "Talk notices": which Talks notify you, quiet hours and whether others may be
// told when you wait in a Talk. Personal preferences: every change applies at
// once and confirms with "Saved" (doc/settings-ux.md).
import { computed, onMounted, ref, watch } from 'vue'
import { Volume2 } from '@lucide/vue'
import { useChatStore } from '../../stores/chat'
import { formatQuietTime, parseQuietTime, useTalkNoticesStore } from '../../stores/talkNotices'
import { usePreferenceSave } from '../../shared/composables/usePreferenceSave'
import { caughtErrorMessage } from '../../shared/lib/api'
import SavedIndicator from '../../shared/components/SavedIndicator.vue'
import { t } from '../../i18n'

const chat = useChatStore()
const notices = useTalkNoticesStore()
const pref = usePreferenceSave()

const loadError = ref('')
const busy = ref(false)
// Keep Talks listed during this visit even after toggling one off, so a misclick is easy to undo.
const listedIds = ref<string[]>([])

const fromInput = ref(formatQuietTime(notices.quietFrom))
const toInput = ref(formatQuietTime(notices.quietTo))
const quietError = ref('')

function syncListed(ids: readonly string[]) {
  const next = new Set(listedIds.value)
  for (const id of ids) next.add(id)
  listedIds.value = [...next]
}

watch(() => notices.bells, syncListed, { immediate: true })
watch(() => notices.quietFrom, v => { fromInput.value = formatQuietTime(v) })
watch(() => notices.quietTo, v => { toInput.value = formatQuietTime(v) })

const listedTalks = computed(() => {
  const byId = new Map(chat.allChannels.map(c => [c.id, c]))
  return listedIds.value
    .map(id => byId.get(id))
    .filter((c): c is NonNullable<typeof c> => !!c)
    .sort((a, b) => a.name.localeCompare(b.name))
})

async function reload() {
  loadError.value = ''
  try {
    await notices.load(true)
    syncListed(notices.bells)
  } catch (err) {
    loadError.value = caughtErrorMessage(err, t('talkNotice.loadFailed'))
  }
}

onMounted(() => { void reload() })

async function toggleTalk(channelId: string) {
  if (busy.value) return
  busy.value = true
  try {
    await pref.run(() => notices.setBell(channelId, !notices.isBelled(channelId)), t('talkNotice.saveFailed'))
  } finally {
    busy.value = false
  }
}

async function commitQuietHours() {
  const from = parseQuietTime(fromInput.value)
  const to = parseQuietTime(toInput.value)
  if (from === null || to === null) {
    quietError.value = t('talkNotice.quietInvalid')
    return
  }
  quietError.value = ''
  fromInput.value = formatQuietTime(from)
  toInput.value = formatQuietTime(to)
  if (from === notices.quietFrom && to === notices.quietTo) return
  if (busy.value) return
  busy.value = true
  try {
    const ok = await pref.run(() => notices.setQuietHours(from, to), t('talkNotice.saveFailed'))
    if (!ok) {
      fromInput.value = formatQuietTime(notices.quietFrom)
      toInput.value = formatQuietTime(notices.quietTo)
    }
  } finally {
    busy.value = false
  }
}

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
  <div class="space-y-6" data-testid="talk-notice-settings">
    <div class="flex items-center justify-between gap-3">
      <h2 class="text-base font-semibold text-mnema-text">{{ $t('talkNotice.settingsTitle') }}</h2>
      <SavedIndicator :visible="pref.saved.value" />
    </div>

    <div v-if="loadError" role="alert" class="rounded-lg border border-mnema-danger/30 bg-mnema-danger/10 p-3 text-sm text-mnema-danger" data-testid="talk-notice-load-error">
      {{ loadError }}
    </div>

    <!-- 1. Belled Talks -->
    <section class="space-y-2.5" data-testid="talk-notice-bells-section">
      <div class="space-y-1">
        <h3 class="settings-title">{{ $t('talkNotice.talksHeading') }}</h3>
        <p class="settings-help">{{ $t('talkNotice.talksHint') }}</p>
      </div>
      <ul v-if="listedTalks.length" class="settings-rows" data-testid="talk-notice-bells-list">
        <li
          v-for="talk in listedTalks"
          :key="talk.id"
          class="flex items-center gap-3 min-h-[52px] px-3.5 py-2.5"
          data-testid="talk-notice-bell-row"
        >
          <Volume2 class="w-4 h-4 shrink-0 text-mnema-tertiary" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate text-sm text-mnema-text">{{ talk.name }}</span>
          <button
            type="button"
            role="switch"
            :data-testid="`talk-notice-row-switch-${talk.id}`"
            :aria-checked="notices.isBelled(talk.id) ? 'true' : 'false'"
            :aria-label="$t('talkNotice.talkSwitchLabel', { name: talk.name })"
            :disabled="busy"
            class="switch shrink-0"
            @click="toggleTalk(talk.id)"
          ></button>
        </li>
      </ul>
      <p v-else class="settings-card text-sm text-mnema-muted" data-testid="talk-notice-bells-empty">
        {{ $t('talkNotice.talksEmpty') }}
      </p>
    </section>

    <!-- 2. Quiet hours -->
    <section class="space-y-2.5" data-testid="talk-notice-quiet-section">
      <div class="space-y-1">
        <h3 class="settings-title">{{ $t('talkNotice.quietHeading') }}</h3>
        <p class="settings-help">{{ $t('talkNotice.quietHint') }}</p>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div class="min-w-0 space-y-1.5">
          <label for="talk-notice-quiet-from" class="block text-xs text-mnema-muted">{{ $t('talkNotice.quietFrom') }}</label>
          <input
            id="talk-notice-quiet-from"
            v-model="fromInput"
            type="text"
            inputmode="numeric"
            autocomplete="off"
            placeholder="23:00"
            data-testid="talk-notice-quiet-from"
            :aria-invalid="quietError ? 'true' : 'false'"
            :disabled="busy"
            class="w-full h-12 rounded-lg border border-mnema-border-field bg-mnema-canvas px-3 font-mono text-base text-mnema-text disabled:opacity-60"
            @blur="commitQuietHours"
            @keydown.enter="commitQuietHours"
          >
        </div>
        <div class="min-w-0 space-y-1.5">
          <label for="talk-notice-quiet-to" class="block text-xs text-mnema-muted">{{ $t('talkNotice.quietTo') }}</label>
          <input
            id="talk-notice-quiet-to"
            v-model="toInput"
            type="text"
            inputmode="numeric"
            autocomplete="off"
            placeholder="09:00"
            data-testid="talk-notice-quiet-to"
            :aria-invalid="quietError ? 'true' : 'false'"
            :disabled="busy"
            class="w-full h-12 rounded-lg border border-mnema-border-field bg-mnema-canvas px-3 font-mono text-base text-mnema-text disabled:opacity-60"
            @blur="commitQuietHours"
            @keydown.enter="commitQuietHours"
          >
        </div>
      </div>
      <p v-if="quietError" role="alert" class="text-xs text-mnema-danger" data-testid="talk-notice-quiet-error">{{ quietError }}</p>
    </section>

    <!-- 3. Notices about you -->
    <section class="space-y-2.5" data-testid="talk-notice-about-section">
      <h3 class="settings-title">{{ $t('talkNotice.aboutYouHeading') }}</h3>
      <div class="settings-rows">
        <div class="flex items-center gap-3.5 p-3.5">
          <span class="min-w-0 flex-1 text-sm leading-snug text-mnema-text">{{ $t('talkNotice.mayBeNamedLabel') }}</span>
          <button
            type="button"
            role="switch"
            data-testid="talk-notice-may-be-named"
            :aria-checked="notices.mayBeNamed ? 'true' : 'false'"
            :aria-label="$t('talkNotice.mayBeNamedLabel')"
            :disabled="busy"
            class="switch shrink-0"
            @click="toggleMayBeNamed"
          ></button>
        </div>
      </div>
      <p class="settings-help">{{ $t('talkNotice.aboutYouHint') }}</p>
    </section>
  </div>
</template>
