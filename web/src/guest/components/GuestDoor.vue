<script setup lang="ts">
import { computed, useId } from 'vue'
import { Hash, MessagesSquare, ShieldCheck, User, Volume2 } from '@lucide/vue'
import type { GuestCheckAnswer, GuestMe } from '../../types/rest'
import type { CheckStatus } from '../composables/useGuestDoor'
import { t } from '../lib/guestI18n'
import { initialsOf, parseRuleItems } from '../lib/guestText'
import GuestBrand from './GuestBrand.vue'

const props = defineProps<{
  communityName: string
  checkStatus: CheckStatus
  checkAnswer: GuestCheckAnswer | null
  name: string
  accepted: boolean
  entering: boolean
  errorMsg: string
  /** A visit this browser still has, in a tab that was not on it: the door asks whether to go on with it. */
  resume?: GuestMe | null
}>()

const emit = defineEmits<{
  'update:name': [value: string]
  'update:accepted': [value: boolean]
  submit: []
  continue: []
  startNew: []
  openPrivacy: []
  signIn: []
}>()

const nameInputId = useId()
const errorId = useId()

const scope = computed(() => props.resume?.place.scope ?? props.checkAnswer?.place?.scope ?? 'talk')
const heading = computed(() => props.communityName || 'Mnema Talk')
const ruleItems = computed(() => parseRuleItems(props.checkAnswer?.rules?.text ?? ''))
const hasRules = computed(() => ruleItems.value.length > 0)
const previewInitial = computed(() => {
  const name = props.resume?.name ?? props.name
  return name.trim() ? initialsOf(name).slice(0, 1) : '?'
})
const peopleCount = computed(() => props.checkAnswer?.people ?? 0)
const avatarSlots = computed(() => Math.min(Math.max(peopleCount.value, 0), 4))

const subtitle = computed(() => {
  const old = props.resume?.place
  if (old) return t('guest.door.resumeSubtitle', { place: old.title || old.name })
  const ans = props.checkAnswer
  if (!ans) return t('guest.door.checking')
  if (ans.ask) return t('guest.door.askSubtitle')
  const place = ans.place
  if (!place) return t('guest.door.checking')
  if (place.scope === 'talk') return t('guest.door.talkSubtitle', { count: ans.people ?? 0 })
  if (place.scope === 'post') {
    return t('guest.door.postSubtitle', { title: place.title || place.name })
  }
  return t('guest.door.chatSubtitle', { place: place.name })
})

const ctaLabel = computed(() => {
  if (props.resume) return t('guest.door.continueAs', { name: props.resume.name })
  if (props.entering) return t('guest.door.entering')
  if (scope.value === 'chat') return t('guest.door.enterChat')
  if (scope.value === 'post') return t('guest.door.enterPost')
  return t('guest.door.enterTalk')
})
</script>

<template>
  <main
    class="min-h-full w-full flex flex-col md:items-center md:justify-center px-5 py-6 md:px-6 md:py-8"
    data-testid="guest-door"
  >
    <div class="w-full max-w-md md:max-w-4xl mx-auto flex-1 md:flex-none flex flex-col md:flex-row md:rounded-2xl md:border md:border-mnema-border md:bg-mnema-elevated md:overflow-hidden justify-between gap-6 md:gap-0">
      <!-- Left / Top summary column -->
      <div class="flex flex-col justify-between gap-5 md:gap-8 md:w-[44%] md:bg-mnema-raised md:border-r md:border-mnema-hairline md:p-8">
        <GuestBrand />

        <div class="flex flex-col items-center gap-4 md:gap-6 text-center [@media(min-height:760px)]:max-md:py-10">
          <div aria-hidden="true" class="flex items-center justify-center gap-2.5 order-2 md:order-1">
            <template v-if="scope === 'talk'">
              <span
                v-for="idx in avatarSlots"
                :key="idx"
                class="w-12 h-12 md:w-14 md:h-14 rounded-full bg-mnema-band border border-mnema-mint/30 text-mnema-mint flex items-center justify-center shrink-0"
              >
                <User class="w-5 h-5 md:w-6 md:h-6" />
              </span>
            </template>
            <span
              v-else-if="scope === 'chat'"
              class="w-12 h-12 md:w-14 md:h-14 rounded-full bg-mnema-band border border-mnema-mint/30 text-mnema-mint flex items-center justify-center shrink-0"
            >
              <Hash class="w-5 h-5 md:w-6 md:h-6" />
            </span>
            <span
              v-else
              class="w-12 h-12 md:w-14 md:h-14 rounded-full bg-mnema-band border border-mnema-mint/30 text-mnema-mint flex items-center justify-center shrink-0"
            >
              <MessagesSquare class="w-5 h-5 md:w-6 md:h-6" />
            </span>
            <span
              class="w-12 h-12 md:w-14 md:h-14 rounded-full border-2 border-dashed border-mnema-mint bg-mnema-accent-subtle text-mnema-mint flex items-center justify-center text-lg md:text-xl font-semibold shrink-0"
              data-testid="guest-door-initial"
            >
              {{ previewInitial }}
            </span>
          </div>

          <div class="space-y-1 order-1 md:order-2">
            <h1 class="text-2xl md:text-[1.625rem] font-bold tracking-tight text-mnema-text text-balance" data-testid="guest-door-heading">
              {{ heading }}
            </h1>
            <p class="text-[0.9375rem] leading-snug text-mnema-muted text-balance" data-testid="guest-door-subtitle">
              {{ subtitle }}
            </p>
          </div>
        </div>

        <div class="hidden md:flex flex-col items-center gap-2.5 text-center">
          <p class="text-xs text-mnema-tertiary">
            {{ $t('guest.door.noAccount') }}
            <button type="button" class="btn-link font-medium underline underline-offset-2" data-testid="guest-door-signin-desktop" @click="emit('signIn')">
              {{ $t('guest.door.signIn') }}
            </button>
          </p>
        </div>
      </div>

      <!-- Right / Bottom form column -->
      <form class="flex-1 flex flex-col justify-between gap-4 md:p-8" @submit.prevent="resume ? emit('continue') : emit('submit')">
        <div class="flex flex-col gap-4">
          <div v-if="!resume">
            <label :for="nameInputId" class="block text-sm font-medium text-mnema-body-ink mb-1.5">
              {{ $t('guest.door.nameLabel') }}
            </label>
            <input
              :id="nameInputId"
              :value="name"
              type="text"
              maxlength="24"
              autocomplete="nickname"
              :placeholder="$t('guest.door.namePlaceholder')"
              :aria-invalid="errorMsg ? 'true' : undefined"
              :aria-describedby="errorMsg ? errorId : undefined"
              class="w-full h-12 rounded-lg border border-mnema-border-field bg-mnema-canvas px-3.5 text-base text-mnema-text"
              data-testid="guest-name-input"
              @input="emit('update:name', ($event.target as HTMLInputElement).value)"
            />
          </div>

          <section
            v-if="hasRules"
            :aria-label="$t('guest.door.rulesHeading')"
            class="border border-mnema-border rounded-lg bg-mnema-surface p-3.5"
            data-testid="guest-rules-card"
          >
            <h2 class="text-sm font-semibold text-mnema-text mb-2">{{ $t('guest.door.rulesHeading') }}</h2>
            <ol class="flex flex-col gap-1.5 text-sm text-mnema-body-ink">
              <li v-for="(item, idx) in ruleItems" :key="idx" class="flex gap-2.5 leading-snug">
                <span class="font-mono text-xs text-mnema-mint w-4 shrink-0 pt-0.5">{{ idx + 1 }}</span>
                <span class="min-w-0 wrap-break-word">{{ item }}</span>
              </li>
            </ol>
          </section>

          <label v-if="!resume" class="flex items-center gap-3 min-h-11 text-sm leading-snug text-mnema-text cursor-pointer">
            <input
              type="checkbox"
              :checked="accepted"
              class="w-5 h-5 shrink-0"
              data-testid="guest-accept-checkbox"
              @change="emit('update:accepted', ($event.target as HTMLInputElement).checked)"
            />
            <span class="min-w-0">
              {{ $t('guest.door.kept') }}
              {{ hasRules ? $t('guest.door.acceptRulesBefore') : $t('guest.door.acceptPrivacyBefore') }}<button
                type="button"
                class="btn-link font-medium underline underline-offset-2"
                data-testid="guest-privacy-link"
                @click.prevent="emit('openPrivacy')"
              >{{ $t('guest.door.privacyLink') }}</button>{{ $t('guest.door.acceptAfter') }}
            </span>
          </label>

          <p
            v-if="errorMsg"
            :id="errorId"
            role="alert"
            class="rounded-md border border-mnema-danger/35 bg-mnema-danger/10 px-3 py-2 text-sm text-mnema-danger"
            data-testid="guest-door-error"
          >
            {{ errorMsg }}
          </p>
        </div>

        <div class="flex flex-col gap-3 pt-2">
          <button
            type="submit"
            :disabled="entering"
            :aria-busy="entering ? 'true' : undefined"
            class="btn btn-primary w-full min-h-13 text-base whitespace-normal py-2"
            :data-testid="resume ? 'guest-resume-continue' : 'guest-enter-button'"
          >
            <Volume2 v-if="scope === 'talk' && !entering && !resume" class="w-5 h-5" aria-hidden="true" />
            <Hash v-else-if="scope === 'chat' && !entering && !resume" class="w-5 h-5" aria-hidden="true" />
            <MessagesSquare v-else-if="scope === 'post' && !entering && !resume" class="w-5 h-5" aria-hidden="true" />
            <span class="min-w-0 wrap-anywhere">{{ ctaLabel }}</span>
          </button>
          <button
            v-if="resume"
            type="button"
            :disabled="entering"
            class="btn btn-secondary w-full min-h-13 text-base whitespace-normal py-2"
            data-testid="guest-resume-new"
            @click="emit('startNew')"
          >
            {{ $t('guest.door.startNew') }}
          </button>

          <div
            v-if="!resume"
            role="status"
            aria-live="polite"
            class="flex items-center justify-center gap-2 text-xs text-mnema-muted"
            data-testid="guest-pow-status"
          >
            <ShieldCheck class="w-4 h-4 text-mnema-mint shrink-0" aria-hidden="true" />
            <span>{{ checkStatus === 'ready' ? $t('guest.door.checkDone') : $t('guest.door.checkWorking') }}</span>
          </div>

          <div class="md:hidden flex flex-col items-center gap-2 text-center">
            <p class="text-xs text-mnema-tertiary">
              {{ $t('guest.door.noAccount') }}
              <button type="button" class="btn-link font-medium underline underline-offset-2" data-testid="guest-door-signin" @click="emit('signIn')">
                {{ $t('guest.door.signIn') }}
              </button>
            </p>
          </div>
        </div>
      </form>
    </div>
  </main>
</template>
