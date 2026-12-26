<script setup lang="ts">
import type { ChannelGuest } from '../lib/guestDoor'
import GuestMark from './GuestMark.vue'

defineProps<{ rows: readonly ChannelGuest[] }>()
</script>

<template>
  <p
    v-for="row in rows"
    :key="row.id + row.at"
    data-testid="guest-arrival"
    class="flex items-center gap-4 px-4 py-1 text-left text-sm leading-5 text-mnema-muted max-md:gap-2 max-md:px-2"
  >
    <span class="flex w-10 shrink-0 justify-center">
      <GuestMark :size="16" />
    </span>
    <span class="min-w-0 text-pretty"><span class="font-medium text-mnema-text">{{ row.name }}</span>{{ ' ' }}<span data-testid="guest-arrival-mid">{{ $t('guestDoor.arrivedMid') }}</span>{{ ' ' }}<span class="font-medium text-mnema-text">{{ row.link_owner_name }}</span></span>
  </p>
</template>
