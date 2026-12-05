import { withStandardErrorResponses } from "@jskit-ai/http-runtime/shared/validators/errorResponses";
import {
  ACTION_FORGET_DEVICE,
  ACTION_READ_PUSH,
  ACTION_REGISTER_DEVICE,
  ACTION_REMOVE_DEVICE,
  ACTION_UPDATE_SETTINGS
} from "./pushActions.js";
import { forgetDeviceInput, registerDeviceInput, removeDeviceInput, updateSettingsInput } from "./inputSchemas.js";

const PUSH_PATHS = Object.freeze({
  OVERVIEW: "/api/push",
  DEVICES: "/api/push/devices",
  FORGET: "/api/push/devices/forget",
  DEVICE: "/api/push/devices/:id",
  SETTINGS: "/api/push/settings"
});

/**
 * The signed-in person's notification routes: what the settings show, registering and forgetting a device, removing
 * one, and the settings.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 */
function registerPushRoutes(router) {
  const route = (method, path, actionId, extra, input) => router.register(method, path, {
    auth: "required",
    actionId,
    meta: { tags: ["push"], summary: extra.summary },
    ...(extra.params ? { params: extra.params } : {}),
    ...(extra.body ? { body: extra.body } : {}),
    responses: withStandardErrorResponses({}, { includeValidation400: Boolean(extra.body || extra.params) }),
    ...(extra.rateLimit ? { rateLimit: extra.rateLimit } : {})
  }, async function (request, reply) {
    reply.code(200).send(await request.executeAction({ actionId, input: input(request) }));
  });

  route("GET", PUSH_PATHS.OVERVIEW, ACTION_READ_PUSH, { summary: "Read the signed-in person's devices and notification settings." },
    () => ({}));
  route("POST", PUSH_PATHS.DEVICES, ACTION_REGISTER_DEVICE, {
    summary: "Register this device for notifications.",
    body: registerDeviceInput,
    rateLimit: { max: 30, timeWindow: "1 minute" }
  }, (request) => request.input.body);
  route("POST", PUSH_PATHS.FORGET, ACTION_FORGET_DEVICE, { summary: "Forget this device, as signing out on it does.", body: forgetDeviceInput },
    (request) => request.input.body);
  route("DELETE", PUSH_PATHS.DEVICE, ACTION_REMOVE_DEVICE, { summary: "Remove one of the signed-in person's devices.", params: removeDeviceInput },
    (request) => ({ id: request.input.params.id }));
  route("PUT", PUSH_PATHS.SETTINGS, ACTION_UPDATE_SETTINGS, { summary: "Save the signed-in person's notification settings.", body: updateSettingsInput },
    (request) => request.input.body);
}

export { PUSH_PATHS, registerPushRoutes };
