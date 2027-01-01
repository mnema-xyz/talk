import { watch } from 'vue'
import { pastedFiles } from '../lib/composerFiles'
import { useAuthStore } from '../../stores/auth'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { replacedSignIn } from './useChannelDraft'

/**
 * Pasted, dropped and picked files are staged in the composer's attachment
 * tray, never sent on their own: the member adds text and sends the message.
 * While the page is not yet where its address leads (`held`) they wait here, as
 * typed words do, and are staged once it is.
 */
export function useComposerFiles(opts: { add: (files: readonly File[]) => void; canAttach: () => boolean; held?: () => boolean }) {
  const toasts = useToastStore()
  const auth = useAuthStore()
  const held = () => opts.held?.() ?? false
  let waiting: File[] = []
  // Whose files wait: another account that signs in meanwhile never gets them.
  let owner: string | undefined

  /** The files that wait, if they are still their owner's; none wait afterwards. */
  function takeWaiting(): File[] {
    const files = owner === auth.user?.id ? waiting : []
    waiting = []
    return files
  }

  watch(held, is => { if (!is) attachFiles(takeWaiting()) })

  function attachFiles(files: readonly File[]) {
    if (!files.length) return
    if (held()) {
      if (owner !== auth.user?.id) waiting = []
      owner = auth.user?.id
      waiting.push(...files)
      return
    }
    if (!opts.canAttach()) {
      toasts.error(t('chat.noAttach'))
      return
    }
    if (replacedSignIn()) return
    opts.add(files)
  }

  /** Files on the clipboard are staged; text pastes as it always did. */
  function onPaste(e: ClipboardEvent) {
    const files = pastedFiles(e.clipboardData)
    if (!files.length) return
    e.preventDefault()
    attachFiles(files)
  }

  /** The hidden file input: stages what was picked and clears it, so the same file can be picked again. */
  function onPick(e: Event) {
    const input = e.target as HTMLInputElement
    attachFiles(Array.from(input.files ?? []))
    input.value = ''
  }

  return { attachFiles, onPaste, onPick, takeWaiting }
}
