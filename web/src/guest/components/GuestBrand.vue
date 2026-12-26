<script setup lang="ts">
// Mnema Talk product mark shown at the top of the guest door, mic/in-app hints
// and end screens.
</script>

<template>
  <div class="flex items-center justify-center gap-2 text-sm font-semibold text-mnema-muted select-none">
    <svg
      width="24"
      height="24"
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      class="shrink-0"
    >
      <g stroke="var(--color-mnema-accent)" stroke-width="3" stroke-linecap="round">
        <line x1="32" y1="32" x2="14" y2="14" />
        <line x1="32" y1="32" x2="50" y2="14" />
        <line x1="32" y1="32" x2="32" y2="54" />
        <path d="M43.59 28.89 A12 12 0 0 1 38 42.39" />
        <path d="M49.39 27.34 A18 18 0 0 1 41 47.59" stroke="var(--color-mnema-mint)" />
        <circle cx="14" cy="14" r="5" fill="var(--color-mnema-canvas)" />
        <circle cx="50" cy="14" r="5" fill="var(--color-mnema-canvas)" />
        <circle cx="32" cy="54" r="5" fill="var(--color-mnema-canvas)" />
      </g>
      <circle cx="32" cy="32" r="6" fill="var(--color-mnema-accent)" />
    </svg>
    <span>Mnema Talk</span>
  </div>
</template>
