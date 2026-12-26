<script setup lang="ts">
// "Take in Max as a member?": everything the server says about this guest
// before a member answers for them. The focus starts on Cancel.
import { computed, onMounted, shallowRef } from 'vue'
import { Clock, Hash, Users, Volume2 } from '@lucide/vue'
import { useAuthStore } from '../../stores/auth'
import { useGuestMembershipStore } from '../../stores/guestMembership'
import { useToastStore } from '../../stores/toast'
import { locale, t } from '../../i18n'
import { caughtErrorMessage } from '../lib/api'
import { PERMISSION_BITS, PERMISSION_KEYS, type PermissionKey } from '../lib/permissions'
import { timeShort } from '../lib/time'
import BaseDialog from './BaseDialog.vue'

const props = defineProps<{ userId: string }>()
const emit = defineEmits<{ close: [] }>()

const membership = useGuestMembershipStore()
const auth = useAuthStore()
const loading = shallowRef(true)
const busy = shallowRef(false)

onMounted(async () => {
  await membership.look(props.userId)
  loading.value = false
})

const info = computed(() => membership.known[props.userId])
const offer = computed(() => !!info.value?.asked_at && !info.value.allowed_by_id)
const name = computed(() => info.value?.name ?? '')
const me = computed(() => auth.user?.display_name || auth.user?.username || '')
const has = (key: PermissionKey) => ((info.value?.permissions ?? 0) & PERMISSION_BITS[key]) !== 0

const subtitle = computed(() => {
  const data = info.value
  if (!data) return ''
  const place = data.place.title ? t('guestDoor.postPlace', { title: data.place.title, place: data.place.name }) : data.place.name
  return t('guestDoor.takeInSubtitle', { name: data.name, place, time: timeShort(data.came_at, locale.value), owner: data.link_owner_name })
})

function names(talks: boolean): string {
  return (info.value?.sees ?? []).filter(channel => (channel.type === 'voice') === talks).map(channel => channel.name).join(', ')
}

const lines = computed(() => {
  const out: { id: string; icon: typeof Hash; text: string }[] = []
  const channels = names(false)
  const talks = names(true)
  if (channels) out.push({ id: 'channels', icon: Hash, text: t(has('send_messages') ? 'guestDoor.canWrite' : 'guestDoor.canRead', { channels }) })
  if (talks && has('connect')) out.push({ id: 'talks', icon: Volume2, text: t(has('video') ? 'guestDoor.canTalkVideo' : 'guestDoor.canTalk', { talks }) })
  out.push({ id: 'people', icon: Users, text: t(has('send_direct_messages') ? 'guestDoor.canDm' : 'guestDoor.canMembers') })
  out.push({ id: 'back', icon: Clock, text: t('guestDoor.canReturn') })
  return out
})

const rights = computed(() => PERMISSION_KEYS.filter(has).map(key => t(`perm.${key}.name`)).join(', '))

const waits = computed(() => [
  info.value?.write_wait_minutes ? t('guestDoor.newWaitWrite', { minutes: info.value.write_wait_minutes }) : '',
  info.value?.speak_wait_minutes ? t('guestDoor.newWaitSpeak', { minutes: info.value.speak_wait_minutes }) : ''
].filter(Boolean).join(' '))

async function takeIn() {
  if (busy.value) return
  busy.value = true
  try {
    await membership.allow(props.userId)
    useToastStore().success(t('guestDoor.takenInNow', { name: name.value }))
    emit('close')
  } catch (e) {
    useToastStore().error(caughtErrorMessage(e, t('guestDoor.takeInFailed')))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <BaseDialog
    panel-class="max-w-[520px]"
    initial-focus="[data-take-in-cancel]"
    :title="info ? $t('guestDoor.takeInTitle', { name }) : $t('guestDoor.takeInMenu')"
    :wrap-title="true"
    :subtitle="subtitle"
    @close="emit('close')"
  >
    <div class="min-h-0 space-y-4 overflow-y-auto px-6 py-4 wrap-anywhere" data-testid="take-in">
      <p v-if="loading" role="status" class="text-sm text-mnema-muted">{{ $t('common.loading') }}</p>
      <p v-else-if="!info" role="alert" class="text-sm text-mnema-muted">{{ $t('guestDoor.takeInGone') }}</p>
      <template v-else>
        <p v-if="info.same_name" role="alert" class="rounded-[10px] border border-mnema-warning/45 bg-mnema-warning/10 px-4 py-3 text-sm text-mnema-text" data-testid="take-in-same-name">{{ $t('guestDoor.sameName', { name }) }}</p>
        <p v-if="!info.asked_at" role="alert" class="text-sm text-mnema-muted">{{ $t('guestDoor.notAsked', { name }) }}</p>
        <p v-if="info.allowed_by_id" role="status" class="text-sm text-mnema-text">{{ $t('guestDoor.alreadyAllowed', { name: info.allowed_by_name ?? '' }) }}</p>
        <section class="rounded-[10px] border border-mnema-hairline bg-mnema-surface px-4 py-3.5">
          <h3 class="text-sm font-semibold text-mnema-text">{{ $t('guestDoor.canTitle', { name }) }}</h3>
          <ul class="mt-2 space-y-2">
            <li v-for="line in lines" :key="line.id" class="flex gap-2.5 text-sm text-mnema-text">
              <component :is="line.icon" class="mt-0.5 h-4 w-4 shrink-0 text-mnema-tertiary" aria-hidden="true" />
              <span class="min-w-0">{{ line.text }}</span>
            </li>
          </ul>
          <p v-if="rights" class="mt-3 text-[13px] leading-[18px] text-mnema-tertiary" data-testid="take-in-rights">{{ $t('guestDoor.rightsOfMembers', { rights }) }}</p>
          <p v-if="waits" class="mt-2 text-[13px] leading-[18px] text-mnema-tertiary">{{ waits }}</p>
        </section>
        <p class="text-base font-semibold text-mnema-text">{{ $t('guestDoor.stays', { name }) }}</p>
        <p class="text-sm text-mnema-muted">{{ $t('guestDoor.takenInKept', { me, name }) }}</p>
        <p class="text-sm text-mnema-muted">{{ $t('guestDoor.holdsWhile', { name }) }}</p>
      </template>
    </div>
    <div class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-mnema-hairline bg-mnema-raised px-4 py-3">
      <button v-if="offer" type="button" class="btn btn-secondary max-md:min-h-11" data-testid="take-in-confirm" :disabled="busy" @click="takeIn">{{ $t('guestDoor.takeInConfirm', { name }) }}</button>
      <button type="button" class="btn btn-secondary max-md:min-h-11" data-take-in-cancel @click="emit('close')">{{ $t('common.cancel') }}</button>
    </div>
  </BaseDialog>
</template>
