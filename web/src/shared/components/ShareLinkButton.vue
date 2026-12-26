<script setup lang="ts">
import { computed } from 'vue'
import { Link } from '@lucide/vue'
import type { Channel } from '../../types/domain'
import type { GuestScope } from '../lib/guestDoor'
import { mayShareChannel, openShareLink } from '../lib/shareLink'

const props = defineProps<{ channel: Channel; scope: GuestScope; postId?: string | undefined; title?: string | undefined }>()
const show = computed(() => mayShareChannel(props.channel, props.scope))

function open() {
  openShareLink({
    channelId: props.channel.id,
    name: props.scope === 'post' ? (props.title || props.channel.name) : props.channel.name,
    scope: props.scope,
    type: props.channel.type,
    ...(props.postId ? { postId: props.postId } : {})
  })
}
</script>

<template>
  <button
    v-if="show"
    type="button"
    data-testid="hop-in"
    class="btn btn-icon h-9 w-9 shrink-0 max-md:h-11 max-md:w-11"
    v-tooltip="$t('guestDoor.shareLabel')"
    :aria-label="$t('guestDoor.shareLabel')"
    @click="open"
  >
    <Link class="h-5 w-5" />
  </button>
</template>
