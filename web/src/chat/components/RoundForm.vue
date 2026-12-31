<script setup lang="ts">
import type { PropType } from 'vue'
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { Minus, Plus, Volume2 } from '@lucide/vue'
import type { Channel } from '../../types/domain'
import { clampNeeded, customProblem, customRange, customStart, ROUND_MAX_NEEDED, ROUND_MAX_TEXT, startOf, type RoundDraft, type RoundWhen } from '../lib/rounds'
import { roundTime } from '../lib/roundText'
import { asShown, CLOCK_MS, roundNow } from '../lib/roundClock'
import { toLocalInputValue } from '../lib/laterTimes'
import { timeShort } from '../../shared/lib/time'
import { locale, t } from '../../i18n'

// The fields of "Who's in?": what, when, how many, in which Talk. The start is
// worked out here in the member's own time zone, at the moment they ask.
const props = defineProps({
  talks: { type: Array as PropType<Channel[]>, required: true },
  busy: { type: Boolean, default: false },
  error: { type: String, default: '' }
})
const draft = defineModel<RoundDraft>('draft', { required: true })
const emit = defineEmits<{ ask: [start: Date] }>()

// The labels follow the clock while the form stays open.
const now = shallowRef(roundNow())
let clock: ReturnType<typeof setInterval> | undefined
onMounted(() => { clock = setInterval(() => { now.value = roundNow() }, CLOCK_MS) })
onBeforeUnmount(() => clearInterval(clock))

const PRESETS = ['now', 'in1h', 'evening'] as const
// The day and time are part of the draft: closing the form must not turn them into another start.
const other = computed(() => draft.value.custom !== null)
const custom = computed(() => draft.value.custom ?? '')
/** What was picked before an offered start was tried out. */
let picked = ''

function presetLabel(preset: typeof PRESETS[number]): string {
  if (preset !== 'evening') return t(`round.${preset}`)
  const start = startOf('evening', now.value)
  // Past nine it is tomorrow's nine, and says so.
  return start.getDate() === now.value.getDate() ? timeShort(start, locale.value) : roundTime(start, now.value)
}

function pickPreset(preset: typeof PRESETS[number]) {
  picked = custom.value || picked
  draft.value.custom = null
  draft.value.when = preset
}

function pickOther() {
  draft.value.custom ??= picked || toLocalInputValue(startOf(draft.value.when, now.value))
}

const range = computed(() => customRange(now.value))
const timeProblem = computed(() => (other.value ? customProblem(custom.value, now.value) : null))
const textMissing = computed(() => !draft.value.text.trim())
// Said once somebody tried: an empty field explains itself before that.
const tried = shallowRef(false)
const timeSaid = computed(() => (timeProblem.value && (custom.value || tried.value) ? t(`round.problem.${timeProblem.value}`) : ''))
// Said beside the field it is about; one thing at a time, the time first.
const textSaid = computed(() => (!timeSaid.value && tried.value && textMissing.value ? t('round.problem.text') : ''))
const said = computed(() => timeSaid.value || props.error)

const textField = shallowRef<HTMLInputElement | null>(null)
const timeField = shallowRef<HTMLInputElement | null>(null)

function submit() {
  tried.value = true
  // "Today 21:00" on the button means today, also in the moment after nine.
  const pressed = asShown(now.value)
  now.value = roundNow()
  // The time first, as its message is said first: focus and message are at one field.
  if (timeProblem.value) return timeField.value?.focus()
  if (textMissing.value) return textField.value?.focus()
  const start = other.value ? customStart(custom.value, now.value) : startOf(draft.value.when, draft.value.when === 'evening' ? pressed : now.value)
  if (!start) return
  if (other.value) draft.value.when = custom.value.slice(-5) as RoundWhen
  emit('ask', start)
}

function changeNeeded(by: number) {
  draft.value.needed = clampNeeded(draft.value.needed + by)
}

// The number stands out in its sentence, wherever the language puts it.
const need = computed(() => {
  const number = String(draft.value.needed)
  const [before = '', after = ''] = t('round.need', { count: draft.value.needed }).split(number)
  return { before, number, after }
})

const chip = 'min-h-9 max-md:min-h-11 rounded-[10px] border px-3.5 py-1 text-sm max-md:text-[0.9375rem] transition-colors focus-ring'
const field = 'h-10 max-md:h-12 w-full rounded-[10px] border border-mnema-border-field bg-mnema-canvas px-3.5 text-base text-mnema-text'
const label = 'mb-1.5 block text-sm font-medium text-mnema-body-ink'
const step = 'flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 items-center justify-center rounded-[10px] border border-mnema-border text-mnema-text transition-colors hover:bg-mnema-hover focus-ring disabled:opacity-40'
</script>

<template>
  <form class="flex flex-col gap-4" data-testid="round-form" novalidate @submit.prevent="submit">
    <div>
      <label for="round-text" :class="label">{{ $t('round.plan') }}</label>
      <input
        id="round-text"
        ref="textField"
        v-model="draft.text"
        v-max-chars="ROUND_MAX_TEXT"
        type="text"
        autocomplete="off"
        :placeholder="$t('round.planPlaceholder')"
        :aria-invalid="tried && textMissing ? 'true' : undefined"
        :aria-describedby="textSaid ? 'round-problem' : undefined"
        :class="field"
      />
      <p v-if="textSaid" id="round-problem" role="alert" class="mt-1.5 text-sm text-mnema-danger" data-testid="round-problem">{{ textSaid }}</p>
    </div>

    <div role="group" aria-labelledby="round-when">
      <div id="round-when" :class="label">{{ $t('round.when') }}</div>
      <div class="flex flex-wrap gap-2">
        <button
          v-for="preset in PRESETS"
          :key="preset"
          type="button"
          :data-testid="`round-when-${preset}`"
          :aria-pressed="!other && draft.when === preset ? 'true' : 'false'"
          :class="[chip, !other && draft.when === preset ? 'border-mnema-accent/50 bg-mnema-accent/14 font-semibold text-mnema-accent-hover' : 'border-mnema-border font-medium text-mnema-body-ink hover:bg-mnema-hover']"
          @click="pickPreset(preset)"
        >{{ presetLabel(preset) }}</button>
        <button
          type="button"
          data-testid="round-when-other"
          :aria-pressed="other ? 'true' : 'false'"
          :class="[chip, other ? 'border-mnema-accent/50 bg-mnema-accent/14 font-semibold text-mnema-accent-hover' : 'border-mnema-border font-medium text-mnema-body-ink hover:bg-mnema-hover']"
          @click="pickOther"
        >{{ $t('round.other') }}</button>
      </div>
      <input
        v-if="other"
        ref="timeField"
        v-model="draft.custom"
        type="datetime-local"
        data-testid="round-time"
        :min="range.min"
        :max="range.max"
        :aria-label="$t('round.otherLabel')"
        :aria-invalid="timeSaid ? 'true' : undefined"
        :aria-describedby="timeSaid ? 'round-problem' : undefined"
        :class="[field, 'mt-2']"
      />
    </div>

    <div class="flex items-center gap-2">
      <p role="status" class="min-w-0 flex-1 text-base text-mnema-text" data-testid="round-need">{{ need.before }}<b class="font-bold tabular-nums">{{ need.number }}</b>{{ need.after }}</p>
      <button type="button" :class="step" data-testid="round-fewer" :disabled="draft.needed <= 1" :aria-label="$t('round.fewer')" @click="changeNeeded(-1)"><Minus class="h-4 w-4" aria-hidden="true" /></button>
      <button type="button" :class="step" data-testid="round-more" :disabled="draft.needed >= ROUND_MAX_NEEDED" :aria-label="$t('round.more')" @click="changeNeeded(1)"><Plus class="h-4 w-4" aria-hidden="true" /></button>
    </div>

    <div>
      <label for="round-talk" :class="label">{{ $t('round.talk') }}</label>
      <div class="relative">
        <Volume2 class="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-mnema-accent" aria-hidden="true" />
        <select
          id="round-talk"
          :value="draft.talkId ?? ''"
          :class="[field, 'truncate pl-10!']"
          @change="draft.talkId = ($event.target as HTMLSelectElement).value || null"
        >
          <option value="">{{ $t('round.noTalk') }}</option>
          <option v-for="talk in talks" :key="talk.id" :value="talk.id">{{ talk.name }}</option>
        </select>
      </div>
    </div>

    <p v-if="!textSaid && said" id="round-problem" role="alert" class="text-sm text-mnema-danger" data-testid="round-problem">{{ said }}</p>

    <button type="submit" class="btn btn-primary min-h-10 max-md:min-h-13 w-full text-[0.9375rem] font-semibold max-md:text-[1.0625rem]" data-testid="round-ask" :disabled="busy" :aria-busy="busy ? 'true' : undefined">{{ $t('round.ask') }}</button>
  </form>
</template>
