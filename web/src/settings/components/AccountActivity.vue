<script setup lang="ts">
// The "Activity" section of the privacy settings: whether others see the
// member's time in Talks and number of messages. The member always does.
import { onMounted, ref } from 'vue'
import { api, isApiError } from '../../shared/lib/api'
import { decodeChatPrivacy } from '../../types/rest'
import { usePermissionsStore } from '../../stores/permissions'
import { t } from '../../i18n'
import { usePreferenceSave } from '../../shared/composables/usePreferenceSave'
import SavedIndicator from '../../shared/components/SavedIndicator.vue'
import StatePanel from '../../shared/components/StatePanel.vue'
import SwitchRow from '../../shared/components/SwitchRow.vue'

const permissions = usePermissionsStore()
const pref = usePreferenceSave()
const hidden = ref<boolean | null>(null)
const failed = ref(false)
const busy = ref(false)
// A request without an answer ends as a failure: retry button for reading, toast for saving.
const REQUEST_MS = 10000

async function load() {
  failed.value = false
  try {
    hidden.value = (await api('/api/users/me/privacy', { decode: decodeChatPrivacy, signal: AbortSignal.timeout(REQUEST_MS) })).hide_activity
  } catch (error) {
    console.warn('Failed to read the privacy settings:', error)
    failed.value = true
  }
}

/** Stores the choice; a failure without words of the server's (the limit ran out) gets ours. */
async function store(next: boolean): Promise<boolean> {
  try {
    return (await api('/api/users/me/privacy', { method: 'PUT', json: { hide_activity: next }, decode: decodeChatPrivacy, signal: AbortSignal.timeout(REQUEST_MS) })).hide_activity
  } catch (error) {
    throw isApiError(error) ? error : new Error(t('draft.saveFailed'))
  }
}

// The switch is disabled while a save runs, so no second call can start; it moves only once the server has stored it.
async function toggle(next: boolean) {
  busy.value = true
  try {
    await pref.run(async () => { hidden.value = await store(next) })
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="settings-card" data-testid="account-activity" aria-labelledby="activity-settings-title">
    <div class="flex items-center justify-between gap-3">
      <h3 id="activity-settings-title" class="settings-title">{{ $t('activity.title') }}</h3>
      <SavedIndicator :visible="pref.saved.value" />
    </div>
    <StatePanel v-if="failed" state="error" retryable data-testid="activity-privacy-failed" @retry="load">{{ $t('activity.privacy.loadFailed') }}</StatePanel>
    <StatePanel v-else-if="hidden === null" state="loading" data-testid="activity-privacy-loading" />
    <template v-else>
      <SwitchRow
        :model-value="hidden"
        :title="$t('activity.privacy.hide')"
        :hint="$t('activity.privacy.hideHint')"
        :disabled="busy"
        data-testid="hide-activity"
        @toggle="toggle"
      />
      <p v-if="!permissions.activityStatsEnabled" class="settings-help" data-testid="activity-community-off">{{ $t('activity.privacy.communityOff') }}</p>
    </template>
  </section>
</template>
