import { resolveActorId } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";

/** The availability engine: orchestration with no persistence of its own. */
function createAvailabilityEngine() {
  /**
   * Reports the availability status and who asked.
   * @param {Record<string, never>} input
   * @param {{ context: object }} options
   */
  async function getStatus(input, { context }) {
    return {
      ok: true,
      feature: "availability-engine",
      mode: "orchestrator",
      requestedBy: resolveActorId(context),
      input
    };
  }

  return Object.freeze({ getStatus });
}

export { createAvailabilityEngine };
