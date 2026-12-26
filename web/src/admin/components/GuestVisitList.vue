<script setup lang="ts">
// Everybody who came as a guest and is not deleted, with "Delete now".
// Name and times both, as two guests may have one name.
import { locale, t } from '../../i18n'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { deleteGuestNow } from '../../shared/lib/guestMembershipActions'
import { dateTime } from '../../shared/lib/time'
import type { GuestVisit } from '../../types/rest'

const door = useGuestDoorStore()

function times(visit: GuestVisit): string {
  const from = dateTime(visit.at, locale.value)
  return visit.ended_at
    ? t('guestDoor.visitEnded', { from, to: dateTime(visit.ended_at, locale.value) })
    : t('guestDoor.visitInside', { from })
}

async function erase(visit: GuestVisit) {
  // The list is read again in either case: the server sends no event for it.
  if (await deleteGuestNow(visit.id, visit.name, `${times(visit)}.`)) await door.loadAdmin()
}
</script>

<template>
  <section class="space-y-2.5" data-testid="guest-visits" :aria-label="$t('guestDoor.visits')">
    <h3 class="text-sm leading-5 font-semibold text-mnema-text">{{ $t('guestDoor.visits') }}</h3>
    <p v-if="!door.adminVisits.length" class="text-sm text-mnema-muted">{{ $t('guestDoor.noVisits') }}</p>
    <ul v-else class="max-h-80 divide-y divide-mnema-hairline overflow-y-auto rounded-[10px] border border-mnema-hairline bg-mnema-surface">
      <li v-for="visit in door.adminVisits" :key="visit.id" data-testid="guest-visit" class="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-2.5">
        <div class="min-w-0 flex-1 basis-40">
          <p class="text-sm leading-5 font-medium text-mnema-text wrap-anywhere">{{ visit.name }}</p>
          <p class="text-[13px] leading-[18px] text-pretty text-mnema-tertiary">{{ times(visit) }}</p>
          <p v-if="visit.address" class="text-[13px] leading-[18px] text-mnema-tertiary wrap-anywhere" data-testid="guest-visit-address">{{ $t('guestDoor.visitAddress', { address: visit.address }) }}</p>
        </div>
        <button type="button" class="btn btn-ghost shrink-0 text-mnema-danger max-md:min-h-11" data-testid="guest-visit-erase" :aria-label="$t('guestDoor.eraseNamed', { name: visit.name, times: times(visit) })" @click="erase(visit)">{{ $t('guestDoor.eraseNow') }}</button>
      </li>
    </ul>
  </section>
</template>
