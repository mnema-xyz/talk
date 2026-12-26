import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from '../../stores/chat'
import { useVoiceStore } from '../../stores/voice'
import { useDmCallsStore } from '../../stores/dmCalls'
import { usePermissionsStore } from '../../stores/permissions'
import { fixtureId } from '../../test-fixtures.fixture'
import { useDmCall } from './useDmCall'

const order: string[] = []
const leaveVoiceChannel = vi.fn(async () => { order.push('leave call') })
vi.mock('../../talk/composables/useWebRTC', () => ({ useWebRTC: () => ({ joinVoiceChannel: vi.fn(), leaveVoiceChannel }) }))

const conversation = fixtureId(30)
const talk = fixtureId(40)

function inCall(channelId: string | null) {
  useVoiceStore().currentChannelId = channelId
  const chat = useChatStore()
  vi.spyOn(chat, 'leaveDm').mockImplementation(async () => { order.push('leave conversation') })
  return chat
}

beforeEach(() => {
  setActivePinia(createPinia())
  order.length = 0
  leaveVoiceChannel.mockClear()
})

describe('leaving a group conversation', () => {
  it('leaves the call first when the call is in the conversation\'s Talk', async () => {
    const chat = inCall(talk)
    useDmCallsStore().track({ conversationId: conversation, talkId: talk, messageId: fixtureId(61), callerId: fixtureId(2), talkName: 'Talk 1' })
    await useDmCall().leaveConversation({ id: conversation })
    expect(order).toEqual(['leave call', 'leave conversation'])
    expect(chat.leaveDm).toHaveBeenCalledWith(conversation)
  })

  it('knows the Talk from the conversation list when no call is tracked', async () => {
    inCall(talk)
    await useDmCall().leaveConversation({ id: conversation, call: { talk_id: talk, caller_id: fixtureId(2), message_id: fixtureId(61), ring_seconds: 0, ringing: false, talk_name: 'Talk 1' } })
    expect(order).toEqual(['leave call', 'leave conversation'])
  })

  it('stays in a call that is somewhere else', async () => {
    inCall(fixtureId(41))
    useDmCallsStore().track({ conversationId: conversation, talkId: talk, messageId: fixtureId(61), callerId: fixtureId(2), talkName: 'Talk 1' })
    await useDmCall().leaveConversation({ id: conversation })
    expect(leaveVoiceChannel).not.toHaveBeenCalled()
    expect(order).toEqual(['leave conversation'])
  })

  it('leaves nothing but the conversation when not in a call', async () => {
    inCall(null)
    await useDmCall().leaveConversation({ id: conversation })
    expect(order).toEqual(['leave conversation'])
  })
})

describe('joining a call answered at once', () => {
  function setup(permissionsKnown: boolean) {
    const chat = useChatStore()
    chat.uncategorized = [{ id: talk, type: 'voice', name: 'Talk 1' }] as never
    const permissions = usePermissionsStore()
    const load = vi.spyOn(permissions, 'load').mockImplementation(async () => {
      permissions.info = { permissions: 0, channels: [], role_ids: [], top_position: 0 } as never
    })
    if (permissionsKnown) permissions.info = { permissions: 0, channels: [{ channel_id: talk, permissions: 1 }], role_ids: [], top_position: 0 } as never
    vi.spyOn(chat, 'fetchChannels').mockResolvedValue(undefined as never)
    vi.spyOn(chat, 'selectChannel').mockResolvedValue(undefined as never)
    return load
  }

  it('waits for the permissions of a Talk that is already in the channel list', async () => {
    const load = setup(false)
    expect(await useDmCall().join(talk)).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('does not wait when the permissions already know the Talk', async () => {
    const load = setup(true)
    expect(await useDmCall().join(talk)).toBe(true)
    expect(load).not.toHaveBeenCalled()
  })
})
