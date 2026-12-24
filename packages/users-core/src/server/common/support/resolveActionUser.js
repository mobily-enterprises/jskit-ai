import { resolveActor } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";

/**
 * The user an account action runs for: the signed-in user (kernel's resolveActor: the context's actor, else the
 * request's user). It never reads the action's input, so a `user` there cannot make the action run for someone else.
 * @param {object} context
 * @param {unknown} [_input] Ignored; kept so existing callers that pass the input keep working.
 */
function resolveActionUser(context, _input) {
  return resolveActor(context);
}

export { resolveActionUser };
