import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../../i18n'
import BaseDialog from '../../shared/components/BaseDialog.vue'
import HeaderPopover from '../../shared/components/HeaderPopover.vue'
import MediaViewerDialog from '../../shared/components/MediaViewerDialog.vue'
import ToastHost from '../../shared/components/ToastHost.vue'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'
import { openViewer, closeViewer } from '../../shared/composables/useMediaViewer'
import { membersOverlay, threadOverlay } from '../../shared/lib/sideColumns'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { fixtureId, messageFixture } from '../../test-fixtures.fixture'
import { clearRecordings } from '../composables/voiceCapture'
import { recordings } from '../composables/voiceRecordings'
import { installMicrophone, microphone, mountComposer, openChannel, ready, record, removeMicrophone, settle } from '../voiceRecorder.fixture'
import RoundPanel from './RoundPanel.vue'
import ThreadComposer from './ThreadComposer.vue'

enableAutoUnmount(afterEach)

const HERE = fixtureId(5)
const THREAD = fixtureId(9)
const { isCompact, navOpen } = useCompactLayout()

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  clearRecordings()
  installMicrophone()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(null, { status: 204 })))
  openChannel()
  useChatStore().showMemberList = false
})
afterEach(() => {
  clearRecordings()
  closeViewer()
  isCompact.value = navOpen.value = membersOverlay.value = threadOverlay.value = false
  removeMicrophone()
})

const openThread = () => { useChatStore().activeThread = messageFixture({ id: THREAD, channel_id: HERE }) }
const mountThread = () => mount(ThreadComposer, { props: { modelValue: '', canSend: true, canAttach: true }, attachTo: document.body })
const phone = () => { isCompact.value = true }

describe('a recording that something is opened over ends and is kept', () => {
  it.each<[string, () => void, () => void]>([
    ['a dialog (the settings, a form)', () => undefined, () => mount(BaseDialog, { props: { title: 'Settings' } })],
    ['the viewer of a picture', () => openViewer({ items: [{ src: '/a.png', name: 'a.png' }], index: 0 }), () => mount(MediaViewerDialog)],
    ['the channel drawer on a phone', phone, () => { navOpen.value = true }],
    ['a thread on a phone', phone, openThread],
    ['a thread over the chat of a narrow window', () => undefined, () => { threadOverlay.value = true; openThread() }],
    ['the member list on a phone', phone, () => { useChatStore().showMemberList = true }],
    ['the mentions, a sheet on a phone', phone, () => mount(HeaderPopover, { props: { title: 'Mentions' } })]
  ])('%s', async (_, before, open) => {
    before()
    const w = mountComposer()
    await record(w)
    open()
    await settle()
    expect(microphone.open()).toBe(0)
    expect(recordings.has(HERE)).toBe(true)
    // Coming back shows the preview.
    expect(w.find('[data-voice-preview]').exists()).toBe(true)
  })

  it('also in a thread, when the member list opens over it', async () => {
    openThread()
    const w = mountThread()
    await record(w)
    membersOverlay.value = true
    await settle()
    expect(microphone.open()).toBe(0)
    expect(recordings.has(`thread:${THREAD}`)).toBe(true)
  })

  it('and a microphone that is granted only under a dialog closes unused', async () => {
    let grant!: () => void
    const track = { stopped: false, stop() { this.stopped = true }, onended: null }
    microphone.answer = () => new Promise<never>(resolve => { grant = () => { microphone.tracks.push(track); resolve({ getTracks: () => [track], getAudioTracks: () => [track] } as never) } })
    const w = mountComposer()
    await record(w, 0)
    mount(BaseDialog, { props: { title: 'Settings' } })
    grant()
    await settle()
    expect(track.stopped).toBe(true)
    expect(recordings.size).toBe(0)
  })
})

describe('a recording goes on', () => {
  it.each<[string, () => unknown]>([
    ['beside a toast', () => { useToastStore().error('No connection'); return mount(ToastHost) }],
    ['beside a thread on a wide window', openThread],
    ['beside the member list on a wide window', () => { useChatStore().showMemberList = true }],
    ['under the mentions of a wide window, which do not reach it', () => mount(HeaderPopover, { props: { title: 'Mentions' } })],
    ['beside the panel of "Who’s in?"', () => mount(RoundPanel, { props: { left: 0, bottom: 0, maxHeight: 300, labelledby: 'x' } })]
  ])('%s', async (_, open) => {
    const w = mountComposer()
    await record(w)
    open()
    await settle()
    await vi.advanceTimersByTimeAsync(5000)
    expect(microphone.open()).toBe(1)
    expect(w.find('[data-voice-recording]').exists()).toBe(true)
  })

  it('when something closes, and one started with something open beside it', async () => {
    const dialog = mount(BaseDialog, { props: { title: 'Settings' } })
    const w = mountComposer()
    await record(w)
    dialog.unmount()
    await settle()
    expect(microphone.open()).toBe(1)
  })
})

describe('the microphone of the thread beside a recording of its channel', () => {
  it('says that one runs and what happens to it; then it is as always', async () => {
    openThread()
    const channel = mountComposer()
    const thread = mountThread()
    const other = () => thread.get('[data-voice-record]')
    expect(other().attributes('aria-label')).toBe('Record a voice message')
    await record(channel)
    expect(other().attributes('aria-label')).toBe('Record here. The other recording stops and waits there.')
    expect(thread.find('[data-voice-elsewhere]').exists()).toBe(true)
    await other().trigger('click')
    await settle()
    expect(recordings.has(HERE)).toBe(true)
    expect(thread.find('[data-voice-recording]').exists()).toBe(true)
    await ready()
    await thread.get('[data-voice-discard]').trigger('click')
    expect(other().attributes('aria-label')).toBe('Record a voice message')
    expect(thread.find('[data-voice-elsewhere]').exists()).toBe(false)
  })
})
