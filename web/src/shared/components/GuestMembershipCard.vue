<script setup lang="ts">
// On a guest's card: that they would like to become a member, or that they may
// sign up now, with the way back.
import { computed, watch } from 'vue'
import { Check, UserPlus } from '@lucide/vue'
import { useAuthStore } from '../../stores/auth'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useGuestMembershipStore } from '../../stores/guestMembership'
import { openTakeIn, takeBack } from '../lib/guestMembershipActions'

const props = defineProps<{ userId: string }>()

const membership = useGuestMembershipStore()
const door = useGuestDoorStore()
const auth = useAuthStore()
const info = computed(() => (membership.known[props.userId]?.asked_at ? membership.known[props.userId] : undefined))
const byMe = computed(() => info.value?.allowed_by_id === auth.user?.id)

watch(() => [props.userId, door.open] as const, ([id, open]) => { if (open) void membership.look(id) }, { immediate: true })
</script>

<template>
  <div v-if="info" class="mt-4" data-testid="guest-membership">
    <div v-if="info.allowed_by_id" class="flex flex-wrap items-center gap-3 rounded-[10px] border border-mnema-accent/25 bg-mnema-accent/10 px-4 py-3">
      <Check class="h-4 w-4 shrink-0 text-mnema-accent" aria-hidden="true" />
      <div class="min-w-0 flex-1 basis-32">
        <p class="text-sm font-semibold text-mnema-text">{{ $t('guestDoor.maySignUp') }}</p>
        <p class="text-[13px] leading-[18px] text-mnema-muted wrap-anywhere">{{ byMe ? $t('guestDoor.allowedByYou') : $t('guestDoor.allowedBy', { name: info.allowed_by_name ?? '' }) }}</p>
      </div>
      <button v-if="info.can_take_back" type="button" class="btn btn-ghost shrink-0 max-md:min-h-11" data-testid="guest-membership-back" @click="takeBack(userId, info.name)">{{ $t('guestDoor.takeBack') }}</button>
    </div>
    <div v-else class="space-y-2">
      <p class="text-sm text-mnema-muted">{{ $t('guestDoor.wouldLike') }}</p>
      <button type="button" class="btn btn-secondary max-md:min-h-11" data-testid="guest-membership-take-in" @click="openTakeIn(userId)">
        <UserPlus class="h-4 w-4" aria-hidden="true" />{{ $t('guestDoor.takeInMenu') }}
      </button>
    </div>
  </div>
</template>
