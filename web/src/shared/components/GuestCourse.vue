<script setup lang="ts">
import { computed } from 'vue'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { arrivalsAfter, arrivalsAll, arrivalsBefore } from '../lib/guestDoor'
import GuestArrivals from './GuestArrivals.vue'

const props = defineProps<{ index?: number; at?: string; panel?: boolean; postId?: string | undefined; list?: 'channel' | 'thread'; empty?: boolean }>()
const chat = useChatStore()
const door = useGuestDoorStore()

const source = computed(() => (props.list === 'thread' ? chat.threadReplies : (chat.messages || [])))
const channelId = computed(() => (props.list === 'thread' ? (chat.activeThread?.channel_id ?? chat.activeChannel?.id ?? '') : (chat.activeChannel?.id ?? '')))
const hidden = computed(() => props.panel || !door.open)

const before = computed(() => {
  if (hidden.value || props.empty || props.at == null || props.index == null) return []
  const prev = props.index > 0 ? source.value[props.index - 1]?.created_at ?? null : null
  return arrivalsBefore(door.visits, { channelId: channelId.value, postId: props.postId, prevAt: prev, at: props.at })
})
const after = computed(() => {
  if (hidden.value || props.empty || props.at == null || props.index == null) return []
  if (props.index !== source.value.length - 1) return []
  return arrivalsAfter(door.visits, { channelId: channelId.value, postId: props.postId, at: props.at })
})
const openRows = computed(() => (hidden.value || !props.empty ? [] : arrivalsAll(door.visits, channelId.value, props.postId)))
</script>

<template>
  <GuestArrivals :rows="openRows" />
  <GuestArrivals :rows="before" />
  <slot />
  <GuestArrivals :rows="after" />
</template>
