// What the call's media group is told when the server restarts under a Talk (stores/voice/awaited.ts).
import { describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { fixtureId, userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import { useAuthStore } from '../../stores/auth'
import { momentNow } from '../../shared/lib/moment'
import { grantMic, installHarness, installRecordingCall, setup } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const [me, bo, cy] = [fixtureId(1), fixtureId(2), fixtureId(3)] as [string, string, string]
const TALK = 'ch-1'

async function inTalk() {
  const call = installRecordingCall()
  const world = setup()
  useAuthStore().user = userFixture({ id: me })
  world.chat.members = [me, bo, cy].map(id => ({ ...userFixture({ id }) })) as typeof world.chat.members
  const seat = (id: string, joined_at: string) => voiceUserFixture({ id, joined_at })
  const join = world.rtc.joinVoiceChannel(TALK)
  await grantMic()
  await join
  world.voice.setVoiceSnapshot({ [TALK]: { [me]: seat(me, 't1'), [bo]: seat(bo, 't2'), [cy]: seat(cy, 't3') } })
  await nextTick()
  return { call, seat, ...world }
}

describe('a server that restarts under my Talk', () => {
  const list = (world: Awaited<ReturnType<typeof inTalk>>, ...ids: string[]) => {
    world.voice.setVoiceSnapshot({ [TALK]: Object.fromEntries(ids.map(id => [id, world.seat(id, 't9')])) })
  }

  it('tells the group who is listed and who is still on the way', async () => {
    const world = await inTalk()
    world.voice.connectionLost(momentNow())
    list(world, bo)
    await nextTick()
    expect(world.call.roster).toHaveBeenLastCalledWith([bo], [cy])
    expect(world.call.start).toHaveBeenCalledOnce()
  })

  it('names a member no longer as soon as it is banned', async () => {
    const world = await inTalk()
    world.voice.connectionLost(momentNow())
    list(world, bo)
    await nextTick()
    world.chat.handleWSEvent({ type: 'user_update', payload: { id: cy, disabled: true } })
    await nextTick()
    expect(world.call.roster).toHaveBeenLastCalledWith([bo], [])
  })

  it('never names one that the member list does not have (banned while my connection was down)', async () => {
    const world = await inTalk()
    world.voice.connectionLost(momentNow())
    world.chat.members = world.chat.members.filter(member => member.id !== cy)
    list(world, bo)
    await nextTick()
    expect(world.call.roster).toHaveBeenLastCalledWith([bo], [])
  })

  it('names nobody any more when the member list cannot be read', async () => {
    const world = await inTalk()
    world.voice.connectionLost(momentNow())
    list(world, bo)
    await nextTick()
    world.chat.membersUnknown = true
    await nextTick()
    expect(world.call.roster).toHaveBeenLastCalledWith([bo], [])
  })

  it('joins the group anew when my seat is gone, and then tells it who is listed', async () => {
    const world = await inTalk()
    const long = momentNow()
    world.voice.connectionLost({ mono: long.mono - 60_000, wall: long.wall - 60_000 })
    world.rtc.rejoinAfterReconnect()
    list(world, bo)
    await nextTick()
    expect(world.call.start).toHaveBeenCalledTimes(2)
    expect(world.call.start).toHaveBeenLastCalledWith(TALK, me)
    expect(world.call.roster).toHaveBeenLastCalledWith([bo], [])
    expect(world.call.start.mock.invocationCallOrder[1]).toBeLessThan(world.call.roster.mock.invocationCallOrder.at(-1) ?? 0)
  })

  it('leaves a join that is not sent yet alone: it has started a call of its own', async () => {
    const call = installRecordingCall()
    const { rtc, voice } = setup()
    useAuthStore().user = userFixture({ id: me })
    const join = rtc.joinVoiceChannel(TALK)
    expect(call.start).toHaveBeenCalledOnce()
    voice.seatLost++
    await nextTick()
    expect(call.start).toHaveBeenCalledOnce()
    await grantMic()
    await join
  })
})
