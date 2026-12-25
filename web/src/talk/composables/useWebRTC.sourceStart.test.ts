import { describe, it, expect, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { installHarness, FakePC, cameraCapture, display, fakeStream, grantMic, joined, negotiate, setup, stubDisplayMedia, type ClientSentEvent } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

// After a stop the server publishes a camera or a screen again only when the
// client says that it is on. So a start must reach it for every video that
// goes out, and none after the stop.

const isCameraStart = (e: ClientSentEvent) => e.type === 'webrtc_request_keyframe' && 'source' in e.payload && e.payload.source === 'camera'
const cameraOrder = (sent: ClientSentEvent[]) => sent.flatMap(e => isCameraStart(e) ? ['start'] : e.type === 'webrtc_camera_stop' ? ['stop'] : [])
const shareOrder = (sent: ClientSentEvent[]) => sent.flatMap(e => e.type === 'webrtc_screenshare_start' ? ['start'] : e.type === 'webrtc_screenshare_stop' ? ['stop'] : [])

function nextCamera(stream = cameraCapture(1280, 720).stream) {
  vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(async () => stream)
}

/** Something the browser takes its time for, until it is released. */
function held() {
  let release = () => {}
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

describe('telling the server that a video is on', () => {
  it('says so for every start of the camera', async () => {
    const { rtc, sent } = await joined()
    nextCamera()
    await rtc.startCamera()
    rtc.stopCamera()
    nextCamera()
    await rtc.startCamera()
    expect(cameraOrder(sent)).toEqual(['start', 'stop', 'start'])
  })

  it('does not wait for the encoder settings', async () => {
    const { rtc, sent, camera } = await joined()
    const settings = held()
    camera.setParameters.mockImplementationOnce(() => settings.wait)
    nextCamera()
    const starting = rtc.startCamera()
    await vi.waitFor(() => expect(cameraOrder(sent)).toEqual(['start']))
    settings.release()
    await starting
  })

  it('stays silent when the camera is switched off before it is on the line', async () => {
    const { rtc, sent, camera } = await joined()
    const line = held()
    camera.replaceTrack.mockImplementationOnce(() => line.wait)
    nextCamera()
    const starting = rtc.startCamera()
    await vi.waitFor(() => expect(camera.replaceTrack).toHaveBeenCalled())
    rtc.stopCamera()
    line.release()
    await starting
    expect(cameraOrder(sent)).toEqual(['stop'])
  })

  it('says so with the offer for a camera switched off and on before the line exists', async () => {
    const { rtc, sent } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    nextCamera()
    await rtc.startCamera()
    rtc.stopCamera()
    const { stream, track } = cameraCapture(1280, 720)
    nextCamera(stream)
    await rtc.startCamera()
    expect(cameraOrder(sent)).toEqual(['stop'])

    await negotiate()
    expect(present(present(FakePC.instances.at(-1)).senders[2]).track).toBe(track)
    expect(cameraOrder(sent)).toEqual(['stop', 'start'])
  })

  it('stays silent about a camera that is off when the offer arrives', async () => {
    const { sent } = await joined()
    expect(cameraOrder(sent)).toEqual([])
  })

  it('does not name a share that was stopped while its new quality was applied', async () => {
    const { rtc, voice, sent, screen } = await joined()
    stubDisplayMedia(display(1920, 1080).stream)
    await rtc.startScreenShare()
    const settings = held()
    const calls = screen.setParameters.mock.calls.length
    screen.setParameters.mockImplementationOnce(() => settings.wait)
    voice.setScreenQuality({ resolution: 720, fps: 30 })
    await vi.waitFor(() => expect(screen.setParameters.mock.calls.length).toBeGreaterThan(calls))
    rtc.stopScreenShare()
    settings.release()
    await new Promise(r => setTimeout(r, 0))
    expect(shareOrder(sent).at(-1)).toBe('stop')

    stubDisplayMedia(fakeStream(['video']))
    await rtc.startScreenShare()
    expect(shareOrder(sent).at(-1)).toBe('start')
  })
})
