import { CLIENT_GUIDE_URL, createReporter, ruleMeta, unwrapChain } from "../support.js";
import { packageNameOf } from "../packageSources.js";

// A page has one service worker for its scope, and push-web registers it: the worker that shows web push
// notifications. A second registration replaces it, so notifications stop; inside a Capacitor app no service worker
// runs at all. This rule reports `serviceWorker.register(...)` anywhere but in @jskit-ai/push-web.

const PUSH_WEB = "@jskit-ai/push-web";

const noServiceWorker = Object.freeze({
  meta: ruleMeta("Report a service worker registered outside @jskit-ai/push-web.", {
    serviceWorker: "This registers a service worker outside @jskit-ai/push-web, replacing the one that shows notifications; inside an app none runs. Add what the worker must do to push-web's worker, or give the reason in an exception."
  }, "service-workers", CLIENT_GUIDE_URL),
  create(context) {
    if (packageNameOf(context.filename) === PUSH_WEB) {
      return {};
    }
    const report = createReporter(context, "no-service-worker");
    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (callee.type !== "MemberExpression" || callee.computed || callee.property.name !== "register") {
          return;
        }
        const owner = unwrapChain(callee.object);
        const named = owner.type === "MemberExpression" && !owner.computed ? owner.property.name : owner.type === "Identifier" ? owner.name : "";
        if (named === "serviceWorker") {
          report(node, "no-service-worker", "serviceWorker", {});
        }
      }
    };
  }
});

export { noServiceWorker };
