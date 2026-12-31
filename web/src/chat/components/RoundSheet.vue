<script setup lang="ts">
// The frame around the form of "Who's in?": a panel above the composer where
// there is room for one, else a dialog (at the bottom edge on a phone).
import { onBeforeUnmount, onMounted, shallowRef, useId } from 'vue'
import { X } from '@lucide/vue'
import BaseDialog from '../../shared/components/BaseDialog.vue'
import RoundPanel from './RoundPanel.vue'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'

const props = defineProps<{ anchor: HTMLElement | null }>()
const emit = defineEmits<{ close: [] }>()

/** What the panel needs above the composer to be read without much scrolling, in rem: large text needs more. */
const ROOM_REM = 24
const GAP = 14
const { isCompact } = useCompactLayout()
const titleId = useId()

interface Place { left: number; bottom: number; maxHeight: number }

function place(): Place | null {
  const box = props.anchor?.getBoundingClientRect()
  if (!box || isCompact.value) return null
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  const maxHeight = box.top - GAP - 8
  if (maxHeight < ROOM_REM * rem) return null
  return { left: Math.max(8, Math.min(box.left, window.innerWidth - 8 - 420)), bottom: window.innerHeight - box.top + GAP, maxHeight }
}

const at = shallowRef(place())
const update = () => { at.value = place() }
onMounted(() => window.addEventListener('resize', update))
onBeforeUnmount(() => window.removeEventListener('resize', update))
</script>

<template>
  <RoundPanel v-if="at" :left="at.left" :bottom="at.bottom" :max-height="at.maxHeight" :labelledby="titleId" @close="emit('close')">
    <h2 :id="titleId" class="mb-4 text-lg font-bold text-mnema-text">{{ $t('round.title') }}</h2>
    <slot />
  </RoundPanel>
  <BaseDialog v-else bottom-sheet panel-class="max-w-[420px]" @close="emit('close')">
    <template #default="{ titleId: dialogTitle, close }">
      <header class="flex items-center gap-2 px-4 pb-3 pt-4">
        <h2 :id="dialogTitle" class="min-w-0 flex-1 text-xl font-bold text-mnema-text">{{ $t('round.title') }}</h2>
        <button type="button" data-dialog-close class="btn btn-icon shrink-0 max-md:h-11 max-md:w-11" :aria-label="$t('common.close')" v-tooltip="$t('common.close')" @click="close"><X class="h-5 w-5" /></button>
      </header>
      <div class="min-h-0 overflow-y-auto px-4 pb-5"><slot /></div>
    </template>
  </BaseDialog>
</template>
