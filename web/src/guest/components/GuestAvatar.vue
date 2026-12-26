<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { initialsOf, memberToneIndex } from '../lib/guestText'

const props = withDefaults(defineProps<{
  id: string
  name: string
  avatarUrl?: string
  isGuest?: boolean
  size?: 'sm' | 'md' | 'lg' | 'xl'
}>(), {
  avatarUrl: '',
  isGuest: false,
  size: 'md'
})

const imageFailed = shallowRef(false)
watch(() => props.avatarUrl, () => { imageFailed.value = false })

const initials = computed(() => initialsOf(props.name))
const showImage = computed(() => !!props.avatarUrl && !imageFailed.value)

const sizeClass = computed(() => {
  switch (props.size) {
    case 'sm': return 'w-7 h-7 text-xs'
    case 'lg': return 'w-12 h-12 text-base'
    case 'xl': return 'w-16 h-16 text-xl'
    default: return 'w-9 h-9 text-xs'
  }
})

const toneClass = computed(() => {
  if (props.isGuest) return 'bg-mnema-hover border border-mnema-border-strong text-mnema-body-ink'
  return `guest-avatar-tone-${memberToneIndex(props.id)}`
})
</script>

<template>
  <div
    :class="['rounded-full shrink-0 flex items-center justify-center font-semibold overflow-hidden select-none', sizeClass, showImage ? 'bg-mnema-surface border border-mnema-border' : toneClass]"
    aria-hidden="true"
  >
    <img
      v-if="showImage"
      :src="avatarUrl"
      alt=""
      class="w-full h-full object-cover"
      loading="lazy"
      @error="imageFailed = true"
    />
    <span v-else>{{ initials }}</span>
  </div>
</template>
