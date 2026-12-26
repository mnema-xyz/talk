<script setup lang="ts">
// "Activity" on a profile: the member's totals, or one neutral line where there
// are none to show. A member who hides them and one who has none yet look the
// same, to the Owner too. The whole section is gone while the community shows
// no totals. The Owner may ask for totals that are missing: if the member hides
// them, the server tells the member first and the answer is shown here once,
// kept nowhere; if not, the server says that nothing is hidden.
import type { PropType } from 'vue'
import type { User } from '../../types/domain'
import { computed, ref, watch } from 'vue'
import { api, isApiError } from '../../shared/lib/api'
import { confirm } from '../../shared/lib/confirm'
import { shownName } from '../../shared/lib/deletedUser'
import { decodeSysnoticeActivityView, type SysnoticeActivityView } from '../../types/rest'
import { showsTotals } from '../../stores/chat/members'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import ActivityStats from './ActivityStats.vue'

const props = defineProps({
  user: { type: Object as PropType<Partial<User>>, required: true },
  isSelf: { type: Boolean, default: false }
})

const permissions = usePermissionsStore()
const features = useServerFeaturesStore()
const toasts = useToastStore()

const shown = computed(() => showsTotals(props.user))
// The one look the Owner asked for; it belongs to this profile while it is open.
const look = ref<SysnoticeActivityView | null>(null)
const busy = ref(false)
// An answer that does not come ends as a failure: the button works again, and another look is another notice.
const LOOK_MS = 15000
watch(() => [props.user.id, shown.value], () => { look.value = null })

const mayLook = computed(() => permissions.isOwner && features.systemNotices && !props.isSelf && props.user.status_text !== undefined)

async function askForTotals() {
  const id = props.user.id
  if (!id || busy.value) return
  const name = shownName(props.user)
  const agreed = await confirm({ title: t('activity.look.title', { name }), body: t('activity.look.body', { name }), confirmLabel: t('activity.look.confirm') })
  if (!agreed) return
  busy.value = true
  try {
    const totals = await api(`/api/admin/users/${id}/activity-view`, { method: 'POST', decode: decodeSysnoticeActivityView, signal: AbortSignal.timeout(LOOK_MS) })
    if (props.user.id === id) look.value = totals
  } catch (e) {
    // Anything but the server's own words (the limit ran out, say) is told in the member's language.
    toasts.error(isApiError(e) ? e.message : t('activity.look.failed'))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="permissions.activityStatsEnabled" data-testid="profile-activity-section">
    <div class="text-xs font-bold uppercase tracking-wider text-mnema-tertiary mb-2">{{ $t('activity.title') }}</div>
    <ActivityStats v-if="shown" :user="user" variant="full" />
    <template v-else>
      <ActivityStats v-if="look" :user="{ ...user, ...look }" variant="full" />
      <p v-else class="text-sm text-mnema-muted" data-testid="activity-none">{{ $t('activity.notShown') }}</p>
      <p v-if="look" class="mt-2 text-xs text-mnema-tertiary" data-testid="activity-look-done">{{ $t('activity.look.done', { name: shownName(user) }) }}</p>
      <button
        v-else-if="mayLook"
        type="button"
        class="mt-1 flex min-h-8 items-center text-sm text-mnema-accent hover:underline disabled:opacity-60 max-md:min-h-11"
        :disabled="busy"
        data-testid="activity-look"
        @click="askForTotals"
      >{{ $t('activity.look.action') }}</button>
      <span class="sr-only" role="status">{{ look ? $t('activity.look.done', { name: shownName(user) }) : '' }}</span>
    </template>
  </div>
</template>
