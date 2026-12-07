import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { authSessionFrameCommand, authSessionLinkCommand, authSessionLinksCommand, authSessionTicketCommand } from "@jskit-ai/auth-core/shared/commands";
import { withStandardErrorResponses } from "@jskit-ai/http-runtime/shared/validators/errorResponses";

/**
 * What a connection that cannot send headers asks for first, signed in: a ticket that signs one stream in with this
 * request's credentials (auth-core's `request.issueConnectionTicket`), or a link that opens one server path as this
 * session for a few minutes (`request.signLink`); and the frame session a signed link to SESSION_FRAME starts.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {{ rateLimits: import("../types.js").AuthRateLimits, service: import("../services/AuthWebService.js").AuthWebService }} dependencies
 */
function registerConnectionRoutes(router, { rateLimits, service }) {
  router.register(
    "POST",
    AUTH_PATHS.SESSION_TICKET,
    {
      auth: "required",
      meta: { tags: ["auth"], summary: "A ticket for one EventSource or WebSocket, signed in as this request" },
      body: authSessionTicketCommand.operation.body,
      responses: withStandardErrorResponses(
        { 200: authSessionTicketCommand.operation.response },
        { includeValidation400: true }
      ),
      rateLimit: rateLimits.sessionTicket
    },
    async function (request, reply) {
      reply.code(200).send({ ticket: await request.issueConnectionTicket(request.input.body.purpose) });
    }
  );

  router.register(
    "POST",
    AUTH_PATHS.SESSION_LINK,
    {
      auth: "required",
      meta: { tags: ["auth"], summary: "A link that opens one server path as this session for a few minutes" },
      body: authSessionLinkCommand.operation.body,
      responses: withStandardErrorResponses(
        { 200: authSessionLinkCommand.operation.response },
        { includeValidation400: true }
      ),
      rateLimit: rateLimits.sessionLink
    },
    async function (request, reply) {
      const { path, ttlSeconds } = request.input.body;
      reply.code(200).send({ url: request.signLink(path, ttlSeconds) });
    }
  );

  // Many links in one request, each path signed as SESSION_LINK signs its one: a screen showing many pictures signs
  // them together, within the same rate limit.
  router.register(
    "POST",
    AUTH_PATHS.SESSION_LINKS,
    {
      auth: "required",
      meta: { tags: ["auth"], summary: "Links that each open one server path as this session for a few minutes" },
      body: authSessionLinksCommand.operation.body,
      responses: withStandardErrorResponses(
        { 200: authSessionLinksCommand.operation.response },
        { includeValidation400: true }
      ),
      rateLimit: rateLimits.sessionLink
    },
    async function (request, reply) {
      const { paths, ttlSeconds } = request.input.body;
      const urls = Object.fromEntries([...new Set(paths)].map((path) => [path, request.signLink(path, ttlSeconds)]));
      reply.code(200).send({ urls });
    }
  );

  // A frame (an app's screen showing one of the server's pages) opens a signed link to this path: its request starts
  // the frame's own session, written as the frame's cookies, and goes on to `to`. Only a signed link starts one.
  router.register(
    "GET",
    AUTH_PATHS.SESSION_FRAME,
    {
      auth: "required",
      meta: { tags: ["auth"], summary: "Start a frame's own session from a signed link, then go on to its page" },
      query: authSessionFrameCommand.operation.query,
      responses: withStandardErrorResponses({}, { includeValidation400: true }),
      rateLimit: rateLimits.sessionLink
    },
    async function (request, reply) {
      if (request.authCredentials !== "link") {
        throw new AppError(403, "A frame's session starts from a signed link.", { code: "auth.frame.linkRequired" });
      }
      // Opened as a whole page, the link would sign that browser in as the link's person (whoever sent it): a browser
      // says where a request's answer goes, and only a frame's starts a frame's session.
      const destination = String(request.headers["sec-fetch-dest"] || "");
      if (destination && destination !== "iframe" && destination !== "frame") {
        throw new AppError(403, "A frame's link opens only inside a frame.", { code: "auth.frame.frameOnly" });
      }
      const { session } = await service.startFrameSession(request);
      service.writeSessionCookies(reply, session);
      reply.redirect(request.input.query.to, 303);
    }
  );
}

export { registerConnectionRoutes };
