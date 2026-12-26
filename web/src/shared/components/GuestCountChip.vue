<script setup lang="ts">
import { computed } from 'vue'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { guestCount } from '../lib/guestDoor'

const props = defineProps<{ channelId: string; postId?: string | undefined; count?: number | undefined }>()
const door = useGuestDoorStore()
const shown = computed(() => {
  if (!door.open) return 0
  if (props.count !== undefined) return props.count
  return guestCount(door.visits, props.channelId, props.postId)
})
</script>

<template>
  <span
    v-if="shown > 0"
    data-testid="guest-count"
    class="shrink-0 whitespace-nowrap rounded-full border border-mnema-accent/40 bg-mnema-accent-subtle px-2 py-0.5 text-xs leading-4 text-mnema-mint"
  >{{ $t('guestDoor.guestCount', { count: shown }) }}</span>
</template>
