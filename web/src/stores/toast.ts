import { defineStore } from 'pinia'
import { ref } from 'vue'
import { t } from '../i18n'
import { createToastClock } from './toastClock'

type ToastType = 'info' | 'success' | 'error'
export interface ToastAction { label: string; onClick: () => void | Promise<void> }
export interface ToastOptions { detail?: string; action?: ToastAction | null; secondary?: ToastAction | null; duration?: number }
export interface ToastInput extends ToastOptions { type?: ToastType; text?: string }
export interface Toast { id: number; type: ToastType; text: string; detail: string; action: ToastAction | null; secondary: ToastAction | null }

const AUTO_DISMISS_MS = 5000
// A notice with a button needs time to be acted on, but must not stay forever.
const ACTION_DISMISS_MS = 20_000
const MAX_VISIBLE = 4

// Toasts: info / success / error. They dismiss themselves after 5 s, except
// errors and toasts with an action, which stay until closed. Hovering or
// focusing a toast pauses its timer, and so does a page nobody sees (toastClock.ts).
export const useToastStore = defineStore('toast', () => {
  const toasts = ref<Toast[]>([])
  const clock = createToastClock(dismiss)
  let seq = 0
  // While the connection banner is up, "can't reach the server" would only repeat it.
  const connectionDown = ref(false)
  const networkIds = new Set<number>()

  function dismiss(id: number) {
    clock.drop(id)
    networkIds.delete(id)
    toasts.value = toasts.value.filter(t => t.id !== id)
  }

  /** The connection banner tells the member already; its toasts go when the link is back. */
  function setConnectionDown(down: boolean) {
    connectionDown.value = down
    if (down) return
    for (const id of [...networkIds]) dismiss(id)
  }

  /** push({ type, text, detail, action: { label, onClick }, duration }) → id */
  function push({ type = 'info', text, detail = '', action = null, secondary = null, duration }: ToastInput = {}) {
    if (!text) return null
    const isNetwork = type === 'error' && text === t('errors.network')
    if (isNetwork && connectionDown.value) return null
    // The same error shown already is not shown again: a burst of refused requests is one message.
    const same = type === 'error' && !action && toasts.value.find(t => t.type === 'error' && !t.action && t.text === text && t.detail === detail)
    if (same) return same.id
    const id = ++seq
    if (isNetwork) networkIds.add(id)
    const all = [...toasts.value, { id, type, text, detail, action, secondary }]
    for (const pushedOut of all.slice(0, -MAX_VISIBLE)) clock.drop(pushedOut.id)
    toasts.value = all.slice(-MAX_VISIBLE)
    const ms = duration ?? (type === 'error' ? 0 : action ? ACTION_DISMISS_MS : AUTO_DISMISS_MS)
    if (ms > 0) clock.arm(id, ms)
    return id
  }

  const info = (text: string, o?: ToastOptions) => push({ ...o, type: 'info', text })
  const success = (text: string, o?: ToastOptions) => push({ ...o, type: 'success', text })
  const error = (text: string, o?: ToastOptions) => push({ ...o, type: 'error', text })

  return { toasts, setConnectionDown, push, dismiss, pause: clock.pause, resume: clock.resume, info, success, error }
})
