<script setup lang="ts">
// Username and password of a guest who becomes a member. The Talk goes on behind it.
import { shallowRef, useId } from 'vue'
import { Volume2 } from '@lucide/vue'
import PasswordInput from '../../shared/components/PasswordInput.vue'
import { proposedUsername } from '../lib/guestRules'
import GuestAvatar from './GuestAvatar.vue'

const props = defineProps<{ id: string; name: string; inTalk: boolean; saving: boolean; error: string }>()
const emit = defineEmits<{ submit: [username: string, password: string]; stay: [] }>()

const username = shallowRef(proposedUsername(props.name))
const password = shallowRef('')
const uid = useId()
</script>

<template>
  <main class="min-h-full w-full max-w-md mx-auto px-5 py-6 flex flex-col" data-testid="guest-signup">
    <div class="flex flex-col items-center text-center pt-5 pb-8">
      <GuestAvatar :id="id" :name="name" is-guest size="xl" />
      <h1 class="mt-4 text-2xl font-bold tracking-tight text-mnema-text text-balance wrap-anywhere">{{ $t('guest.member.keepPlace', { name }) }}</h1>
      <p class="mt-1.5 text-base text-mnema-muted text-balance">{{ $t('guest.member.keepBody') }}</p>
    </div>

    <form class="flex-1 flex flex-col gap-5" novalidate @submit.prevent="emit('submit', username, password)">
      <div class="flex flex-col gap-1.5">
        <label :for="`${uid}-name`" class="text-sm font-medium text-mnema-body-ink">{{ $t('guest.member.username') }}</label>
        <input
          :id="`${uid}-name`"
          v-model="username"
          type="text"
          maxlength="32"
          autocomplete="username"
          autocapitalize="none"
          spellcheck="false"
          :aria-describedby="`${uid}-name-hint`"
          class="w-full h-12 rounded-lg border border-mnema-border-field bg-mnema-canvas px-3.5 text-base text-mnema-text"
          data-testid="guest-signup-username"
        />
        <p :id="`${uid}-name-hint`" class="text-xs text-mnema-tertiary">{{ $t('guest.member.usernameHint') }}</p>
      </div>
      <div class="flex flex-col gap-1.5">
        <label :for="`${uid}-password`" class="text-sm font-medium text-mnema-body-ink">{{ $t('guest.member.password') }}</label>
        <PasswordInput
          :id="`${uid}-password`"
          v-model="password"
          class="h-12 text-base"
          autocomplete="new-password"
          :aria-describedby="`${uid}-password-hint`"
          data-testid="guest-signup-password"
        />
        <p :id="`${uid}-password-hint`" class="text-xs text-mnema-tertiary">{{ $t('guest.member.passwordHint') }}</p>
      </div>

      <p v-if="error" role="alert" class="text-sm text-mnema-danger" data-testid="guest-signup-error">{{ error }}</p>

      <div class="mt-auto flex flex-col gap-2.5">
        <p v-if="inTalk" class="flex items-center justify-center gap-2 pb-2 text-sm text-mnema-mint">
          <Volume2 class="w-4 h-4 shrink-0" aria-hidden="true" />
          {{ $t('guest.member.stayInTalk') }}
        </p>
        <button type="submit" class="btn btn-primary w-full min-h-12 text-base" :disabled="saving" :aria-busy="saving ? 'true' : undefined" data-testid="guest-signup-submit">
          {{ $t(saving ? 'guest.member.saving' : 'guest.member.become') }}
        </button>
        <button type="button" class="btn btn-ghost w-full min-h-12 text-base" :disabled="saving" data-testid="guest-signup-stay" @click="emit('stay')">
          {{ $t('guest.member.stayGuest') }}
        </button>
      </div>
    </form>
  </main>
</template>
