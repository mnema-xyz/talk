<script setup lang="ts">
import type { Component } from 'vue'
import type { Toast } from '../../stores/toast'
import { AlertCircle, Check, Info, X } from '@lucide/vue'
import { useToastStore } from '../../stores/toast'

const toastStore = useToastStore()

const icons: Record<Toast['type'], Component> = { error: AlertCircle, success: Check, info: Info }
const tones: Record<Toast['type'], string> = { error: 'text-mnema-danger', success: 'text-mnema-accent', info: 'text-mnema-mint' }

// A plain toast closes with a click; errors and toasts with an action have their own button.
function dismissPlain(toast: Toast) {
  if (toast.type !== 'error' && !toast.action) toastStore.dismiss(toast.id)
}

function runAction(toast: Toast, which: 'action' | 'secondary' = 'action') {
  toast[which]?.onClick?.()
  toastStore.dismiss(toast.id)
}
</script>

<template>
  <div
    class="@container pointer-events-none fixed bottom-24 right-5 z-60 flex max-h-[calc(100dvh-7rem)] w-[360px] max-w-[calc(100vw-2.5rem)] flex-col gap-2 max-md:bottom-auto max-md:top-3 max-md:right-3 max-md:left-3 max-md:w-auto max-md:max-w-none max-md:max-h-[calc(var(--app-h,100dvh)-1.5rem)]"
    aria-live="polite"
  >
    <!-- Notices higher than the screen together shrink and scroll their text. A box narrow in rem (large
         text) puts icon and X on a line of their own, so that the text has the whole width. -->
    <div
      v-for="toast in toastStore.toasts"
      :key="toast.id"
      :role="toast.type === 'error' ? 'alert' : 'status'"
      data-toast
      :data-type="toast.type"
      @mouseenter="toastStore.pause(toast.id)"
      @mouseleave="toastStore.resume(toast.id)"
      @focusin="toastStore.pause(toast.id)"
      @focusout="toastStore.resume(toast.id)"
      @click="dismissPlain(toast)"
      class="pointer-events-auto grid min-h-0 grid-cols-[1rem_minmax(0,1fr)_1.75rem] grid-rows-[minmax(0,auto)] items-start gap-x-2.5 gap-y-2 overflow-y-auto rounded-lg bg-mnema-elevated py-3 pl-3.5 pr-2 shadow-popover @max-[14rem]:grid-cols-[1rem_minmax(0,1fr)_auto] @max-[14rem]:grid-rows-[auto_minmax(0,auto)] @max-[14rem]:gap-y-1 @max-[14rem]:p-2"
    >
      <component :is="icons[toast.type] || Info" :class="['col-start-1 row-start-1 mt-0.5 h-4 w-4 @max-[14rem]:mt-0 @max-[14rem]:self-center', tones[toast.type] || tones.info, toast.type === 'success' ? 'success-pulse' : '']" />
      <div class="col-start-2 row-start-1 max-h-full min-h-0 min-w-0 overflow-y-auto text-sm @max-[14rem]:col-span-3 @max-[14rem]:col-start-1 @max-[14rem]:row-start-2">
        <div class="wrap-break-word text-mnema-text">{{ toast.text }}</div>
        <div v-if="toast.detail" class="wrap-break-word text-[13px] text-mnema-tertiary">{{ toast.detail }}</div>
      </div>
      <div v-if="toast.action" class="col-start-2 row-start-2 flex flex-wrap gap-2 @max-[14rem]:col-span-3 @max-[14rem]:col-start-1 @max-[14rem]:row-start-3">
        <button
          type="button"
          class="pointer-events-auto min-h-7 max-w-full wrap-break-word rounded-md bg-mnema-elevated px-3 py-1 text-left text-[13px] font-semibold text-mnema-text shadow-ring transition hover:bg-mnema-hover"
          @click="runAction(toast)"
        >{{ toast.action.label }}</button>
        <button
          v-if="toast.secondary"
          type="button"
          class="pointer-events-auto min-h-7 max-w-full wrap-break-word rounded-md px-3 py-1 text-left text-[13px] text-mnema-muted transition hover:bg-mnema-hover hover:text-mnema-text"
          @click="runAction(toast, 'secondary')"
        >{{ toast.secondary.label }}</button>
      </div>
      <button
        v-if="toast.type === 'error' || toast.action"
        type="button"
        :aria-label="$t('common.close')"
        v-tooltip="$t('common.close')"
        class="btn btn-icon pointer-events-auto col-start-3 row-start-1 -mt-1 h-7 w-7 @max-[14rem]:mt-0 @max-[14rem]:min-h-[44px] @max-[14rem]:min-w-[44px]"
        @click="toastStore.dismiss(toast.id)"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>
  </div>
</template>
