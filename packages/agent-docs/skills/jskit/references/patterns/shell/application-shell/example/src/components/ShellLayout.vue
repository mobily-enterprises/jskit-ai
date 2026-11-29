<script setup>
import PackageShellLayout from "@jskit-ai/shell-web/client/components/ShellLayout";

// Keep drawerWidth, railWidth, navigationItemSpacing, and future shell props package-owned.
// A template, not a render function, whose root is the layout alone (no comment beside it): the page a surface gives
// reaches the layout as a stable slot, so the layout redraws its app bar, navigation and page area only when what they
// show changes. Pages give the layout their content; write the layout's own slots (top-left, top-right, menu) here, as
// template slots.
defineOptions({ name: "ShellLayout", inheritAttrs: false });
</script>

<template>
  <PackageShellLayout v-bind="$attrs">
    <slot />
  </PackageShellLayout>
</template>
