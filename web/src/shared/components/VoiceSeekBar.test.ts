import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import VoiceSeekBar from './VoiceSeekBar.vue'

const bar = (position: number, restClass?: string) => mount(VoiceSeekBar, {
  props: { bars: [8, 16, 24, 8], position, duration: 40, label: 'Position', spoken: '0:20 of 0:40', ...(restClass ? { restClass } : {}) }
})
const classes = (w: ReturnType<typeof bar>) => w.findAll('[aria-hidden="true"] span').map(b => b.classes().at(-1))

describe('the loudness bars of a recording or a voice message', () => {
  it('moves by five seconds, to the start and to the end with the keyboard, and takes a jump', async () => {
    const w = bar(20)
    const slider = w.get('input')
    for (const key of ['ArrowLeft', 'ArrowDown', 'PageDown', 'ArrowRight', 'ArrowUp', 'PageUp', 'Home', 'End']) await slider.trigger('keydown', { key })
    await slider.setValue('31')
    expect(w.emitted('seek')?.map(args => (args as number[])[0])).toEqual([15, 15, 15, 25, 25, 25, 0, 40, 31])
  })

  it('leaves other keys and shortcuts to the page', async () => {
    const w = bar(20)
    await w.get('input').trigger('keydown', { key: 'a' })
    await w.get('input').trigger('keydown', { key: 'Home', ctrlKey: true })
    expect(w.emitted('seek')).toBeUndefined()
  })

  it('colours what was played, and the rest as the place it stands in asks', () => {
    expect(classes(bar(20))).toEqual(['bg-mnema-accent', 'bg-mnema-accent', 'bg-mnema-border-field', 'bg-mnema-border-field'])
    expect(classes(bar(20, 'bg-mnema-tertiary/70'))).toEqual(['bg-mnema-accent', 'bg-mnema-accent', 'bg-mnema-tertiary/70', 'bg-mnema-tertiary/70'])
  })
})
