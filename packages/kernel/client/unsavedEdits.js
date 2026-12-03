// Whether any form on the page holds edits the person has not saved: each form registers its own check (http-web's
// useUnsavedEdits does), and what would replace the page under the person (a live update's reload) asks first.

// readable-check: allow module-state - shared resource: every form on the page answers to the one page-wide check
const checks = new Set();

/**
 * Adds a form's check; the function it answers removes it.
 * @param {() => boolean} check
 * @returns {() => void}
 */
// readable-check: allow module-registry - shared resource: every form on the page answers to the one page-wide check, which a page's reload asks
function registerUnsavedEdits(check) {
  checks.add(check);
  return () => {
    checks.delete(check);
  };
}

/** Whether any registered form has unsaved edits. */
function pageHasUnsavedEdits() {
  return [...checks].some((check) => check() === true);
}

export { pageHasUnsavedEdits, registerUnsavedEdits };
