<script setup lang="ts">
// Lazily loads the shared LegalModal and full i18n only when a guest taps the
// privacy policy link, keeping them out of the initial /j/{code} bundle.
import { defineAsyncComponent, watch } from 'vue'
import { guestLocale, setGuestFallbackTranslator } from '../lib/guestI18n'

const emit = defineEmits<{ close: [] }>()

let syncLocale: ((l: string) => void) | null = null

const LazyLegalModal = defineAsyncComponent(async () => {
  const [i18nMod, modalMod] = await Promise.all([
    import('../../i18n'),
    import('../../shared/components/LegalModal.vue'),
    import('../../i18n/messages')
  ])
  syncLocale = i18nMod.setLocale
  i18nMod.setLocale(guestLocale.value)
  setGuestFallbackTranslator((key, params) => i18nMod.t(key, params))
  return modalMod.default
})

watch(guestLocale, next => { syncLocale?.(next) })
</script>

<template>
  <LazyLegalModal @close="emit('close')" />
</template>
