import { withStandardErrorResponses } from "@jskit-ai/http-runtime/shared/validators/errorResponses";
import {
  ACTION_CURRENT,
  ACTION_PAUSE,
  ACTION_PIN,
  ACTION_PUBLISH,
  ACTION_REPORT,
  ACTION_STATUS,
  ACTION_UNPIN,
  ACTION_WITHDRAW
} from "./liveUpdateActions.js";
import { channelInput, currentInput, pauseInput, publishInput, reportInput, statusInput, versionInput } from "./inputSchemas.js";

const LIVE_UPDATE_PATHS = Object.freeze({
  CURRENT: "/api/mobile/bundles/current",
  DOWNLOAD: "/api/mobile/bundles/:id/download",
  REPORT: "/api/mobile/bundles/report",
  PUBLISH: "/api/mobile/bundles",
  WITHDRAW: "/api/mobile/bundles/withdraw",
  PIN: "/api/mobile/bundles/pin",
  UNPIN: "/api/mobile/bundles/unpin",
  PAUSE: "/api/mobile/bundles/pause",
  STATUS: "/api/mobile/bundles/status"
});

/**
 * The devices' routes (public: what is current, a bundle's zip, a report) and the operator's (a service key's, acting as
 * someone the app's authorize lets manage bundles: publish, withdraw, pin, unpin, pause, status).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {{ liveUpdates: import("./types.js").LiveUpdates }} dependencies
 */
function registerLiveUpdateRoutes(router, { liveUpdates }) {
  const meta = (summary) => ({ tags: ["mobile"], summary });
  router.register("GET", LIVE_UPDATE_PATHS.CURRENT, {
    auth: "public",
    actionId: ACTION_CURRENT,
    meta: meta("Answer which live bundle a device should run."),
    query: currentInput,
    responses: withStandardErrorResponses({}, { includeValidation400: true }),
    rateLimit: { max: 60, timeWindow: "1 minute" }
  }, async function currentBundle(request, reply) {
    reply.code(200).send(await request.executeAction({ actionId: ACTION_CURRENT, input: request.input.query }));
  });
  router.register("GET", LIVE_UPDATE_PATHS.DOWNLOAD, {
    auth: "public",
    meta: meta("Download a live bundle's zip."),
    rateLimit: { max: 30, timeWindow: "1 minute" }
  }, async function downloadBundle(request, reply) {
    const bundle = /^\d+$/u.test(String(request.params.id)) ? await liveUpdates.download(String(request.params.id)) : null;
    if (!bundle) {
      reply.code(404).send({ code: "mobileLiveUpdates.bundleUnknown" });
      return;
    }
    reply.header("content-type", "application/zip");
    reply.header("cache-control", "public, max-age=31536000, immutable");
    reply.header("content-disposition", `attachment; filename="bundle-${bundle.version}.zip"`);
    reply.code(200).send(bundle.bytes);
  });
  router.register("POST", LIVE_UPDATE_PATHS.REPORT, {
    auth: "public",
    csrfProtection: false,
    actionId: ACTION_REPORT,
    meta: meta("Record whether a device started a live bundle."),
    body: reportInput,
    responses: withStandardErrorResponses({}, { includeValidation400: true }),
    rateLimit: { max: 10, timeWindow: "1 minute" }
  }, async function reportBundle(request, reply) {
    reply.code(200).send(await request.executeAction({ actionId: ACTION_REPORT, input: request.input.body }));
  });

  const operator = (method, path, actionId, input, summary, extra = {}) => router.register(method, path, {
    auth: "required",
    config: { credentials: "bearer" },
    actionId,
    meta: meta(summary),
    ...(method === "GET" ? { query: input } : { body: input }),
    responses: withStandardErrorResponses({}, { includeValidation400: true }),
    rateLimit: { max: 30, timeWindow: "1 minute" },
    ...extra
  }, async function (request, reply) {
    reply.code(200).send(await request.executeAction({ actionId, input: method === "GET" ? request.input.query : request.input.body }));
  });
  operator("POST", LIVE_UPDATE_PATHS.PUBLISH, ACTION_PUBLISH, publishInput, "Publish a signed live bundle on a channel.", {
    bodyLimit: 60 * 1024 * 1024
  });
  operator("POST", LIVE_UPDATE_PATHS.WITHDRAW, ACTION_WITHDRAW, versionInput, "Withdraw a live bundle: no device gets it again.");
  operator("POST", LIVE_UPDATE_PATHS.PIN, ACTION_PIN, versionInput, "Offer one live bundle on a channel until unpinned.");
  operator("POST", LIVE_UPDATE_PATHS.UNPIN, ACTION_UNPIN, channelInput, "Offer a channel's newest live bundle again.");
  operator("POST", LIVE_UPDATE_PATHS.PAUSE, ACTION_PAUSE, pauseInput, "Pause or resume offering new live bundles on a channel.");
  operator("GET", LIVE_UPDATE_PATHS.STATUS, ACTION_STATUS, statusInput, "List a channel's live bundles and what devices reported.");
}

export { LIVE_UPDATE_PATHS, registerLiveUpdateRoutes };
