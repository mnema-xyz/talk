<script setup lang="ts">
// Renders guest message text via typed tokens (no v-html anywhere).
import { computed } from 'vue'
import { tokenizeGuestText } from '../lib/guestText'

const props = defineProps<{ text: string }>()
const tokens = computed(() => tokenizeGuestText(props.text))
</script>

<template>
  <span class="whitespace-pre-wrap wrap-break-word select-text">
    <template v-for="(tok, idx) in tokens" :key="idx">
      <strong v-if="tok.kind === 'bold'" class="font-semibold">{{ tok.value }}</strong>
      <em v-else-if="tok.kind === 'italic'" class="italic">{{ tok.value }}</em>
      <del v-else-if="tok.kind === 'strike'" class="line-through text-mnema-muted">{{ tok.value }}</del>
      <code
        v-else-if="tok.kind === 'code'"
        class="rounded-sm bg-mnema-surface border border-mnema-hairline px-1 py-0.5 font-mono text-[0.875em]"
      >{{ tok.value }}</code>
      <a
        v-else-if="tok.kind === 'link'"
        :href="tok.href"
        target="_blank"
        rel="noopener noreferrer"
        class="text-mnema-accent underline underline-offset-2 hover:text-mnema-accent-hover break-all"
      >{{ tok.label }}</a>
      <img
        v-else-if="tok.kind === 'emoji'"
        :src="tok.src"
        :alt="tok.name"
        :title="tok.name"
        class="inline-block w-5 h-5 align-text-bottom object-contain"
        loading="lazy"
      />
      <template v-else>{{ tok.value }}</template>
    </template>
  </span>
</template>
