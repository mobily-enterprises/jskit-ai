import { onMounted, ref } from "vue";

/**
 * The products for sale with the store's own title and price, for a screen that sells them: `offers` once loaded,
 * `loading`, and `error` when the store or the server did not answer (`reload` tries again).
 * @param {import("./types.js").StorePurchasesClient} storePurchases
 */
function useStoreProducts(storePurchases) {
  const offers = ref([]);
  const loading = ref(true);
  const error = ref(null);

  async function reload() {
    loading.value = true;
    error.value = null;
    try {
      offers.value = await storePurchases.offers();
    } catch (failure) {
      error.value = failure;
    } finally {
      loading.value = false;
    }
  }

  onMounted(reload);
  return { offers, loading, error, reload };
}

export { useStoreProducts };
