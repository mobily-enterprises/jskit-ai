import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// Deleting the console owner's account would leave the console without an owner, and the next person to sign in would
// become it. users-core asks every package before deleting an account (account.deletion-check); the console refuses
// for its owner.

/**
 * The `account.deletion-check` listener that refuses the console owner's deletion.
 * @param {{ isConsoleOwnerUserId: (userId: string) => Promise<boolean> }} dependencies
 */
function createConsoleOwnerDeletionCheck({ isConsoleOwnerUserId }) {
  function matches(event) {
    return event.type === "account.deletion-check";
  }

  async function handle(event) {
    if (await isConsoleOwnerUserId(String(event.userId))) {
      throw new AppError(409, "The console's owner can't delete their account: the console would pass to the next person to sign in.", {
        code: "console.owner.deletionRefused"
      });
    }
  }

  return Object.freeze({
    id: "console.account-deletion-check",
    matches,
    handle
  });
}

export { createConsoleOwnerDeletionCheck };
