<script setup>
const props = defineProps({
  runtime: {
    type: Object,
    required: true
  }
});

const signInMethods = props.runtime.signInMethods;
</script>

<template>
  <div class="account-settings-section">
    <v-list lines="two" class="account-settings-section__methods py-0">
      <v-list-item
        v-for="method in signInMethods.methods.value"
        :key="method.provider"
        :title="method.label"
        :subtitle="method.linked ? 'Linked' : 'Not linked'"
      >
        <template #append>
          <v-btn
            v-if="method.linked"
            variant="text"
            color="error"
            :loading="signInMethods.unlinkingProvider.value === method.provider"
            :disabled="!method.canUnlink || signInMethods.isRefreshing.value"
            @click="signInMethods.unlink(method.provider)"
          >
            Unlink
          </v-btn>
          <v-btn
            v-else
            variant="tonal"
            color="primary"
            :disabled="!method.canLink || signInMethods.isRefreshing.value"
            @click="signInMethods.link(method.provider)"
          >
            Link
          </v-btn>
        </template>
      </v-list-item>
    </v-list>
    <p
      v-if="signInMethods.methods.value.some((method) => method.linked && !method.canUnlink)"
      class="account-settings-section__hint text-body-medium on-surface-variant mb-0"
    >
      Your only sign-in method can't be unlinked. Set a password or link another provider first.
    </p>
  </div>
</template>

<style scoped>
.account-settings-section {
  overflow: hidden;
}

/* The methods and the hint start at the page's margin, as every section's content does. */
.account-settings-section__methods .v-list-item {
  padding-inline: 0;
}

.account-settings-section__hint {
  padding: 0 0 1rem;
}
</style>
