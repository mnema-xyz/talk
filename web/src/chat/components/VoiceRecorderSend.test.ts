import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../../i18n'
import { platform } from '../../shared/lib/platform'
import type { XhrReply } from '../../shared/lib/xhrUpload'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { VOICE_DESKTOP_MS, VOICE_STALL_MS } from '../../stores/chat/voiceMessage'
import { useLifetimeStore } from '../../stores/lifetime'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { channelFixture, fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'
import { clearRecordings } from '../composables/voiceCapture'
import { maybeSent, recordings } from '../composables/voiceRecordings'
import { beginDraftSession, channelDraftKey, DRAFT_SESSION_KEY, getDraft, setDraft } from '../lib/drafts'
import { installMicrophone, mountComposer, openChannel, record, removeMicrophone, settle, stop } from '../voiceRecorder.fixture'
import ChatArea from './ChatArea.vue'
import ThreadComposer from './ThreadComposer.vue'

type Upload = (path: string, method: string, form: FormData, onProgress: () => void, signal: AbortSignal) => Promise<XhrReply>
const { upload } = vi.hoisted(() => ({ upload: vi.fn<Upload>() }))
vi.mock('../../shared/lib/xhrUpload', () => ({ xhrUpload: upload }))

enableAutoUnmount(afterEach)

const HERE = fixtureId(5)
const ME = fixtureId(1)
const stored = (over = {}) => ({ ...messageFixture({ id: fixtureId(40), channel_id: HERE, user_id: ME, content: '' }), ...over })
const answers = (status: number, body: unknown): XhrReply => ({ status, body, sessionState: null })
const refuses = (status: number, code: string, message: string) => answers(status, { error: { code, message } })

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  clearRecordings()
  installMicrophone()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ message_lifetimes_enabled: true, message_lifetime_max_seconds: 2592000 }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  upload.mockReset()
  upload.mockImplementation(async () => answers(201, stored()))
  useAuthStore().user = userFixture({ id: ME })
  openChannel()
})
afterEach(() => {
  clearRecordings()
  removeMicrophone()
})

const form = (call = 0) => upload.mock.calls[call]![2]
const address = (call = 0) => new URL(upload.mock.calls[call]![0], 'https://talk.example')
const nonceOf = (path: string) => new URL(path, 'https://talk.example').searchParams.get('nonce')!
const toasts = () => useToastStore().toasts.map(toast => toast.text)
type Shown = Parameters<typeof record>[0]

async function recorded<T extends Shown>(w: T): Promise<T> {
  await record(w)
  await stop(w)
  return w
}
async function send(w: Shown) {
  await w.get('[data-voice-send]').trigger('click')
  await settle()
}
const kept = (w: Shown) => w.find('[data-voice-preview]').exists()

describe('sending a voice message', () => {
  it('goes to its channel with the loudness and an id of its own, and the field comes back', async () => {
    const w = await recorded(mountComposer())
    await send(w)
    expect(address().pathname).toBe(`/api/channels/${HERE}/voice-messages`)
    expect(upload.mock.calls[0]![1]).toBe('POST')
    // In the address, where the server sees it before it refuses or reads anything.
    expect(address().searchParams.get('nonce')).toMatch(/^[0-9a-f-]{36}$/)
    expect([...form().keys()]).toEqual(['peaks', 'file'])
    expect(atob(String(form().get('peaks')))).toHaveLength(64)
    expect((form().get('file') as File).size).toBe(500)
    expect(kept(w)).toBe(false)
    expect(w.emitted('posted')).toHaveLength(1)
    expect(useChatStore().messages.map(m => m.id)).toContain(fixtureId(40))
  })

  it('answers the message the composer replies to, which is then done', async () => {
    const w = await recorded(mountComposer({ replyingTo: { id: fixtureId(9), display_name: 'Ben' } }))
    await send(w)
    expect(form().get('reply_to_id')).toBe(fixtureId(9))
    expect(w.emitted('cancel-reply')).toHaveLength(1)
  })

  it('disappears after the time chosen for the conversation', async () => {
    useServerFeaturesStore().list = ['messages.voice', 'messages.lifetime']
    const lifetimes = useLifetimeStore()
    await lifetimes.load()
    lifetimes.choose(HERE, 3600)
    const w = await recorded(mountComposer())
    await send(w)
    expect(form().get('lifetime_seconds')).toBe('3600')
  })

  it('goes into the thread it was recorded in, with the lifetime of the thread', async () => {
    useServerFeaturesStore().list = ['messages.voice', 'messages.lifetime']
    const thread = fixtureId(9)
    useChatStore().activeThread = messageFixture({ id: thread, channel_id: HERE })
    const lifetimes = useLifetimeStore()
    await lifetimes.load()
    lifetimes.choose(`thread:${thread}`, 60)
    const w = await recorded(mount(ThreadComposer, { props: { modelValue: '', canSend: true, canAttach: true, replyingTo: { id: fixtureId(11) } } }))
    expect(recordings.has(HERE)).toBe(false)
    upload.mockResolvedValueOnce(answers(201, stored({ parent_id: thread })))
    await send(w)
    expect(form().get('parent_id')).toBe(thread)
    expect(form().get('reply_to_id')).toBe(fixtureId(11))
    expect(form().get('lifetime_seconds')).toBe('60')
    expect(kept(w)).toBe(false)
    expect(w.emitted('cancel-reply')).toHaveLength(1)
  })

  it('shows the newest messages after it, for somebody who was reading old ones', async () => {
    const chat = useChatStore()
    const jump = vi.spyOn(chat, 'jumpToLatest').mockResolvedValue(true)
    chat.hasMoreAfter = true
    await send(await recorded(mountComposer()))
    expect(jump).toHaveBeenCalledOnce()
  })

  it('is sent once however often the button is pressed, and says that it is on its way', async () => {
    let arrive!: (reply: XhrReply) => void
    upload.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve }))
    const w = await recorded(mountComposer())
    await send(w)
    await send(w)
    await w.get('[data-voice-discard]').trigger('click')
    expect(w.get('[data-voice-line]').text()).toBe('Sending…')
    expect(kept(w)).toBe(true)
    arrive(answers(201, stored()))
    await settle()
    expect(upload).toHaveBeenCalledOnce()
    expect(kept(w)).toBe(false)
  })
})

describe('a voice message that was refused', () => {
  it.each<[string, XhrReply]>([
    ['slow mode', refuses(429, 'RATE_LIMITED', 'slow mode: wait 7 s before the next message')],
    ['too many requests', refuses(429, 'RATE_LIMITED', 'too many requests: retry in 7 s')],
    ['a timeout', refuses(403, 'FORBIDDEN', 'you are timed out')],
    ['the quota', refuses(413, 'PAYLOAD_TOO_LARGE', 'your upload quota is used up')],
    ['the upload limit', refuses(413, 'PAYLOAD_TOO_LARGE', 'file exceeds the 1 MB limit')],
    ['automod', refuses(400, 'INVALID_INPUT', 'blocked by the community rules')],
    ['no storage', refuses(503, 'UNAVAILABLE', 'file storage is not configured')],
    ['a broken answer', answers(502, null)]
  ])('is kept and says why: %s; the next try is the same send', async (_, refusal) => {
    upload.mockResolvedValueOnce(refusal)
    const w = await recorded(mountComposer())
    await send(w)
    expect(kept(w)).toBe(true)
    expect(toasts()).toHaveLength(1)
    expect(w.emitted('refused')).toHaveLength(1)
    await send(w)
    expect(kept(w)).toBe(false)
    expect(address(1).href).toBe(address(0).href)
    expect((form(1).get('file') as File).size).toBe(500)
  })

  it('is kept without a network', async () => {
    upload.mockRejectedValueOnce(new Error('network'))
    const w = await recorded(mountComposer())
    await send(w)
    expect(kept(w)).toBe(true)
    expect(toasts()).toHaveLength(1)
    await send(w)
    expect(kept(w)).toBe(false)
  })

  /** A line that never answers; the signal is the only way out. */
  const silent: Upload = (_path, _method, _form, _progress, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  })

  it('is given back when the line goes silent, but not while it is only slow', async () => {
    let progress!: () => void
    upload.mockImplementationOnce((path, method, body, onProgress, signal) => { progress = onProgress; return silent(path, method, body, onProgress, signal) })
    const w = await recorded(mountComposer())
    await send(w)
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(VOICE_STALL_MS - 1000)
      progress()
    }
    expect(w.get('[data-voice-line]').text()).toBe('Sending…')
    await vi.advanceTimersByTimeAsync(VOICE_STALL_MS)
    expect(w.get('[data-voice-line]').text()).toBe('Not sent yet.')
    expect(toasts()).toHaveLength(1)
  })

  it('has more time in the desktop app, where nothing is heard of an upload until the answer', async () => {
    const desktop = vi.spyOn(platform, 'isTrustedDesktop').mockReturnValue(true)
    onTestFinished(() => desktop.mockRestore())
    const line = vi.fn<typeof fetch>((_, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }))
    vi.stubGlobal('fetch', line)
    const w = await recorded(mountComposer())
    await send(w)
    expect(line).toHaveBeenCalledWith(expect.stringContaining('/voice-messages?nonce='), expect.objectContaining({ body: expect.any(FormData) }))
    await vi.advanceTimersByTimeAsync(VOICE_DESKTOP_MS - 1000)
    expect(w.get('[data-voice-line]').text()).toBe('Sending…')
    await vi.advanceTimersByTimeAsync(1000)
    expect(w.get('[data-voice-line]').text()).toBe('Not sent yet.')
  })

  it.each<[string, () => XhrReply]>([
    ['lost', () => { throw new Error('network') }],
    ['replaced by the error of a proxy', () => answers(504, null)]
  ])('is done when the answer was %s but the message is there already', async (_, lost) => {
    upload.mockImplementationOnce(async path => {
      useChatStore().handleWSEvent({ type: 'message_create', payload: stored({ nonce: nonceOf(path) }) })
      return lost()
    })
    const w = await recorded(mountComposer())
    await send(w)
    expect(kept(w)).toBe(false)
    expect(toasts()).toEqual([])
    expect(useChatStore().messages.filter(m => m.id === fixtureId(40))).toHaveLength(1)
  })

  it('is not offered for ever when an earlier try had arrived and was deleted since', async () => {
    upload.mockResolvedValueOnce(refuses(410, 'MESSAGE_DELETED', 'this message was deleted and is not sent again'))
    const w = await recorded(mountComposer())
    await send(w)
    expect(kept(w)).toBe(false)
    expect(toasts()).toHaveLength(1)
  })

  it('goes out without the reply when the answered message is gone', async () => {
    upload.mockResolvedValueOnce(refuses(400, 'INVALID_INPUT', 'message to reply to not found'))
    const w = await recorded(mountComposer({ replyingTo: { id: fixtureId(9) } }))
    await send(w)
    expect(form(1).has('reply_to_id')).toBe(false)
    expect(address(1).href).toBe(address(0).href)
    expect(kept(w)).toBe(false)
  })
})

describe('a voice message that cannot go out right now', () => {
  it('waits for the end of slow mode', async () => {
    const w = await recorded(mountComposer())
    await w.setProps({ limit: { text: 'Slow mode', blocks: true, tone: 'calm' } })
    expect(w.get('[data-voice-send]').attributes('disabled')).toBeDefined()
    await w.setProps({ limit: null })
    expect(w.get('[data-voice-send]').attributes('disabled')).toBeUndefined()
  })

  it('stays with a member who was timed out, and says why', async () => {
    const w = await recorded(mountComposer())
    await w.setProps({ canSend: false, canAttach: false, placeholder: 'You are timed out.' })
    expect(w.get('[data-voice-line]').text()).toBe('You are timed out.')
    expect(w.get('[data-voice-send]').attributes('disabled')).toBeDefined()
    await w.setProps({ canSend: true })
    expect(w.get('[data-voice-line]').text()).toBe('You can’t attach files here.')
  })
})

describe('a voice message that may have arrived although no answer came', () => {
  const held = { canSend: false, canAttach: false, placeholder: 'You are timed out.', limit: { text: 'Slow mode', blocks: true, tone: 'calm' as const } }

  it.each<[string, () => Promise<XhrReply>]>([
    ['no answer', () => Promise.reject(new Error('network'))],
    ['the error of a proxy', async () => answers(504, null)]
  ])('can be asked for again in slow mode and in a timeout: the server knows it (%s)', async (_, lost) => {
    upload.mockImplementationOnce(lost)
    const w = await recorded(mountComposer())
    await send(w)
    await w.setProps(held)
    expect(w.get('[data-voice-send]').attributes('disabled')).toBeUndefined()
    await send(w)
    expect(kept(w)).toBe(false)
    expect(maybeSent.size).toBe(0)
    expect(address(1).href).toBe(address(0).href)
  })

  it('is not sent again by itself once the server has forgotten its id: the member looks first', async () => {
    upload.mockImplementationOnce(() => Promise.reject(new Error('network')))
    const w = await recorded(mountComposer())
    await send(w)
    // A tab left open overnight and longer.
    const later = Date.now() + 23 * 60 * 60 * 1000 + 1
    vi.spyOn(Date, 'now').mockReturnValue(later)
    await send(w)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(kept(w)).toBe(true)
    expect(toasts()).toContain('This recording may have arrived already. Check whether it is there before you send it again.')
    await send(w)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(kept(w)).toBe(false)
    vi.restoreAllMocks()
  })

  it('but not after the server said no', async () => {
    upload.mockResolvedValueOnce(refuses(429, 'RATE_LIMITED', 'too many requests: retry in 7 s'))
    const w = await recorded(mountComposer())
    await send(w)
    await w.setProps(held)
    expect(w.get('[data-voice-send]').attributes('disabled')).toBeDefined()
  })
})

describe('a recording and another account in the same browser', () => {
  // What signing in as somebody else in a second tab leaves behind: the cookie and the draft session are theirs.
  const signedInElsewhere = () => localStorage.setItem(DRAFT_SESSION_KEY, `${fixtureId(2)}:other`)

  it('is sent when the browser storage was cleared under the open page', async () => {
    beginDraftSession(ME)
    const w = await recorded(mountComposer())
    localStorage.clear()
    await send(w)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(toasts()).toEqual([])
  })

  it('is not sent under the other account, and is gone from the tab it was made in', async () => {
    beginDraftSession(ME)
    const w = await recorded(mountComposer())
    signedInElsewhere()
    await send(w)
    expect(upload).not.toHaveBeenCalled()
    expect(recordings.size).toBe(0)
    expect(kept(w)).toBe(false)
  })

  it('is not tried again without its reply once the account changed while it was on its way', async () => {
    beginDraftSession(ME)
    upload.mockImplementationOnce(async () => { signedInElsewhere(); return refuses(400, 'INVALID_INPUT', 'message to reply to not found') })
    const w = await recorded(mountComposer({ replyingTo: { id: fixtureId(9) } }))
    await send(w)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(maybeSent.size).toBe(0)
    // This tab still looks signed in: the recording must not seem to be sent.
    expect(toasts()).toEqual(['You’re no longer signed in here. Whether the voice message still arrived, you’ll see once you’re signed in.'])
  })

  it('nor under an account that signed in in this very tab while it was on its way', async () => {
    beginDraftSession(ME)
    upload.mockImplementationOnce(async () => {
      beginDraftSession(fixtureId(2))
      useAuthStore().user = userFixture({ id: fixtureId(2) })
      return refuses(400, 'INVALID_INPUT', 'message to reply to not found')
    })
    const w = await recorded(mountComposer({ replyingTo: { id: fixtureId(9) } }))
    await send(w)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(toasts()).toEqual([])
  })

  it('says so when the session was over at the press: a recording that is gone must not look sent', async () => {
    beginDraftSession(ME)
    upload.mockImplementationOnce(async () => { useAuthStore().user = null; clearRecordings(); return refuses(401, 'UNAUTHORIZED', 'no session') })
    const w = await recorded(mountComposer())
    await send(w)
    expect(toasts()).toEqual(['Not sent: you’re no longer signed in here. The recording is gone.'])
  })

  it.each<[string, () => XhrReply]>([
    ['the server stored it and answered', () => answers(201, stored())],
    ['no answer came', () => { throw new TypeError('network') }]
  ])('does not say "not sent" of one the server may have: %s', async (_, answer) => {
    beginDraftSession(ME)
    upload.mockImplementationOnce(async () => { void useAuthStore().logout().catch(() => {}); useChatStore().resetCommunityState(); await settle(); return answer() })
    const w = await recorded(mountComposer())
    await send(w)
    await settle()
    expect(toasts()).toEqual(['You’re no longer signed in here. Whether the voice message still arrived, you’ll see once you’re signed in.'])
  })

  it('does not leave a button that does nothing in a tab that goes on looking signed in', async () => {
    beginDraftSession(ME)
    signedInElsewhere()
    const w = await recorded(mountComposer())
    await send(w)
    expect(upload).not.toHaveBeenCalled()
    expect(kept(w)).toBe(false)
    expect(toasts()).toEqual(['Not sent: you’re no longer signed in here. The recording is gone.'])
  })

  const heard = async () => {
    window.dispatchEvent(new StorageEvent('storage', { key: DRAFT_SESSION_KEY, newValue: localStorage.getItem(DRAFT_SESSION_KEY) }))
    await settle()
  }

  it('is dropped as soon as the tab hears of it, and that is said', async () => {
    beginDraftSession(ME)
    const w = await recorded(mountComposer())
    signedInElsewhere()
    await heard()
    expect(recordings.size).toBe(0)
    expect(kept(w)).toBe(false)
    expect(toasts()).toEqual(['Not sent: you’re no longer signed in here. The recording is gone.'])
  })

  it('says so of one that was still being recorded', async () => {
    beginDraftSession(ME)
    await record(mountComposer())
    signedInElsewhere()
    await heard()
    expect(toasts()).toEqual(['Not sent: you’re no longer signed in here. The recording is gone.'])
  })

  it('does not say "not sent" of one that was tried without an answer', async () => {
    beginDraftSession(ME)
    upload.mockImplementationOnce(async () => { throw new TypeError('network') })
    const w = await recorded(mountComposer())
    await send(w)
    useToastStore().toasts.splice(0)
    signedInElsewhere()
    await heard()
    expect(toasts()).toEqual(['You’re no longer signed in here. Whether the voice message still arrived, you’ll see once you’re signed in.'])
  })

  it('says nothing about a recording when the other tab signed out', async () => {
    beginDraftSession(ME)
    await recorded(mountComposer())
    localStorage.setItem(DRAFT_SESSION_KEY, '')
    await heard()
    expect(recordings.size).toBe(0)
    expect(toasts()).toEqual([])
  })

  it('says nothing about one that is on its way until its answer is there', async () => {
    beginDraftSession(ME)
    let arrive!: (reply: XhrReply) => void
    upload.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve }))
    const w = await recorded(mountComposer())
    await send(w)
    signedInElsewhere()
    await heard()
    expect(toasts()).toEqual([])
    arrive(answers(201, stored()))
    await settle()
    expect(toasts()).toEqual([])
  })
})

describe('leaving while a voice message is on its way', () => {
  let arrive!: (reply: XhrReply) => void
  beforeEach(() => { upload.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve })) })

  it('sends it to the channel it was made in; the text begun there stays, its answered message does not', async () => {
    const reply = { id: fixtureId(9), display_name: 'Ben' }
    const w = await recorded(mountComposer({ replyingTo: reply }))
    await send(w)
    openChannel(fixtureId(6), 'other')
    setDraft(ME, channelDraftKey(HERE), { text: 'half a thought', reply })
    arrive(answers(201, stored()))
    await settle()
    expect(recordings.size).toBe(0)
    expect(w.emitted('posted')).toBeUndefined()
    expect(getDraft(ME, channelDraftKey(HERE))).toEqual({ text: 'half a thought', reply: null })
  })

  it('keeps it there when it is refused, and says so', async () => {
    const w = await recorded(mountComposer())
    await send(w)
    openChannel(fixtureId(6), 'other')
    arrive(refuses(429, 'RATE_LIMITED', 'slow mode: wait 7 s before the next message'))
    await settle()
    expect(recordings.has(HERE)).toBe(true)
    expect(kept(w)).toBe(false)
    expect(w.emitted('refused')).toBeUndefined()
    expect(toasts()).toHaveLength(1)
  })
})

it('a wait the server names is counted down in the channel', async () => {
  const chat = useChatStore()
  chat.activeChannel = channelFixture({ id: HERE, name: 'general', type: 'text', slow_mode_seconds: 30 })
  vi.spyOn((await import('../../stores/permissions')).usePermissionsStore(), 'canIn').mockImplementation((_, key) => key !== 'manage_messages')
  const w = await recorded(mount(ChatArea, { attachTo: document.body }))
  upload.mockResolvedValueOnce(refuses(429, 'RATE_LIMITED', 'slow mode: wait 7 s before the next message'))
  await send(w)
  expect(w.get('[data-testid="composer-limit"]').text()).toContain('0:07')
  expect(w.get('[data-voice-send]').attributes('disabled')).toBeDefined()
  await vi.advanceTimersByTimeAsync(7500)
  expect(w.get('[data-voice-send]').attributes('disabled')).toBeUndefined()
})
