<script setup>
import { inject, toRef } from "vue";
import { useShellPullToRefresh } from "../composables/useShellPullToRefresh.js";
import { NO_SHELL_WEB_REFRESH_RUNTIME, SHELL_WEB_REFRESH_RUNTIME_KEY } from "../runtime/refreshRuntime.js";

// ShellLayout's pull-to-refresh indicator. It owns the gesture's state, so each move of a pull redraws this indicator
// alone, never the layout around the page.
const props = defineProps({
  // True on a compact layout, the only one that refreshes on a pull.
  enabled: {
    type: Boolean,
    default: false
  }
});

/** @type {import("../types.js").ShellRefreshRuntime} */
const refreshRuntime = inject(SHELL_WEB_REFRESH_RUNTIME_KEY, NO_SHELL_WEB_REFRESH_RUNTIME);
const {
  pullRefreshing,
  pullProgress,
  pullIndicatorVisible,
  pullRefreshLabel,
  pullRefreshStyle
} = useShellPullToRefresh({ enabled: toRef(props, "enabled"), refreshRuntime });
</script>

<template>
  <div
    v-if="pullIndicatorVisible"
    class="shell-layout__pull-refresh"
    :class="{ 'shell-layout__pull-refresh--refreshing': pullRefreshing }"
    :style="pullRefreshStyle"
    data-testid="jskit-shell-pull-refresh"
    aria-live="polite"
  >
    <v-progress-circular
      :model-value="pullProgress"
      :indeterminate="pullRefreshing"
      color="primary"
      size="22"
      width="3"
    />
    <span class="shell-layout__pull-refresh-label">{{ pullRefreshLabel }}</span>
  </div>
</template>

<style scoped>
.shell-layout__pull-refresh {
  align-items: center;
  background: rgb(var(--v-theme-surface-container-low));
  border-radius: 9999px;
  box-shadow:
    0 1px 2px 0 rgba(var(--v-theme-shadow), 0.3),
    0 2px 6px 2px rgba(var(--v-theme-shadow), 0.15);
  color: rgb(var(--v-theme-on-surface));
  display: flex;
  gap: 8px;
  left: 50%;
  opacity: min(1, calc(var(--shell-pull-refresh-distance) / 56));
  padding: 8px 12px;
  pointer-events: none;
  position: fixed;
  top: calc(env(safe-area-inset-top, 0px) + 72px);
  transform: translate3d(-50%, calc((var(--shell-pull-refresh-distance) - 72px) * 0.35), 0);
  transition:
    opacity 200ms cubic-bezier(0.2, 0, 0, 1),
    transform 200ms cubic-bezier(0.2, 0, 0, 1);
  z-index: 2700;
}

.shell-layout__pull-refresh--refreshing {
  opacity: 1;
}

.shell-layout__pull-refresh-label {
  font-size: 0.75rem;
  font-weight: 500;
  letter-spacing: 0.03125rem;
  line-height: 1rem;
  white-space: nowrap;
}
</style>
