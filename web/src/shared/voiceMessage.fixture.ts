// A voice message as the server is to send it, and an audio element whose
// events a test fires itself: the test DOM plays nothing.

import {
    fixtureId
} from '../test-fixtures.fixture'
import type {
    MediaAttachment
} from '../types/domain'

export const peaksOf = (bytes: number[]) => btoa(String.fromCharCode(...bytes))

export function voiceAttachment(over: Partial < MediaAttachment > = {}): MediaAttachment {
    const id = over.id ?? fixtureId(60)
    return {
        id,
        url: `/api/media/${id}`,
        original_filename: 'voice-message.m4a',
        mime_type: 'audio/mp4',
        size_bytes: 180_000,
        is_deleted: false,
        voice_ms: 42_000,
        voice_peaks: peaksOf(Array.from({
            length: 64
        }, (_, i) => (i * 37) % 256)),
        ...over
    }
}

export class FakeAudio extends EventTarget {
    static made: FakeAudio[] = []
    private attributes = new Map < string, string > ()
    paused = true
    ended = false
    readyState = 0
    currentTime = 0
    duration = Number.NaN
    playbackRate = 1
    defaultPlaybackRate = 1
    loads = 0
    /** What the next play() answers with. */
    refusal: DOMException | null = null

    constructor() {
        super()
        FakeAudio.made.push(this)
    }

    getAttribute(name: string) {
        return this.attributes.get(name) ?? null
    }
    removeAttribute(name: string) {
        this.attributes.delete(name)
    }
    get src() {
        return this.attributes.get('src') ?? ''
    }
    set src(url: string) {
        this.attributes.set('src', url)
    }

    play(): Promise < void > {
        this.ended = false
        if (this.refusal) return Promise.reject(this.refusal)
        this.paused = false
        return Promise.resolve()
    }

    pause() {
        this.paused = true
    }

    load() {
        this.loads++
        this.paused = true
        this.readyState = 0
        this.currentTime = 0
    }

    fire(type: string) {
        this.dispatchEvent(new Event(type))
    }

    /** The file arrived and sounds. */
    arrive() {
        this.readyState = 4
        // Browsers apply defaultPlaybackRate when a new media resource loads.
        this.playbackRate = this.defaultPlaybackRate
        this.fire('loadedmetadata')
        this.fire('play')
        this.fire('playing')
    }

    at(seconds: number) {
        this.currentTime = seconds
        this.fire('timeupdate')
    }

    finish() {
        this.paused = true
        this.ended = true
        this.fire('pause')
        this.fire('ended')
    }
}