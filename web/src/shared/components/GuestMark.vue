<script setup lang="ts">
// A mint arch with a person, beside the name of somebody who came in through
// a guest link. It stands outside the name, so a name cannot fake it and a
// long name that is cut does not take it along.
defineProps({
  // 14 px in lists, tiles and chat; 15 px on the profile card; 16 px on the arrival line.
  size: { type: Number, default: 14 }
})
</script>

<template>
  <span
    class="inline-flex shrink-0 text-mnema-mint"
    role="img"
    :aria-label="$t('chat.guest')"
    v-tooltip.visual="$t('chat.guest')"
    data-testid="guest-mark"
  >
    <svg :width="size" :height="size" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path d="M1.6 13V6.4a5.4 5.4 0 0 1 10.8 0V13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      <circle cx="7" cy="6.1" r="1.9" fill="currentColor" />
      <path d="M3.9 13a3.1 3.6 0 0 1 6.2 0Z" fill="currentColor" />
    </svg>
  </span>
</template>
