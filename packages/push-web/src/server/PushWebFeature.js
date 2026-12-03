import { defineFeature } from "@jskit-ai/kernel/server/features";
import { registerServiceWorkerRoutes } from "./serviceWorkerRoutes.js";

const PushWebFeature = defineFeature({
  id: "push.web.server",
  domain: "push",
  requires: {
    http: "runtime.http"
  },
  /** @param {{ http: import("@jskit-ai/kernel/server/types").RuntimeHttp }} capabilities */
  setup({ http }) {
    registerServiceWorkerRoutes(http.router);
    return {};
  }
});

export { PushWebFeature };
