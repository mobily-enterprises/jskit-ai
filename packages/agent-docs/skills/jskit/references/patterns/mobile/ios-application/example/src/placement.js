import { createPlacementRegistry } from "@jskit-ai/shell-web/client/placement";

const registry = createPlacementRegistry();
const { addPlacement } = registry;

// The "please update" screen. It renders nothing until the server refuses this app version (426); then its
// full-screen dialog covers the app, wherever the shell's status outlet is.
addPlacement({
  id: "mobile.update-required",
  target: "shell.status",
  kind: "component",
  surfaces: ["*"],
  order: 1000,
  componentToken: "mobile.web.update-required"
});

// The "Updating…" screen. It renders nothing until the server refuses this app's screens as too old (426 naming its
// bundle); then it covers the app while the current bundle downloads and starts.
addPlacement({
  id: "mobile.updating",
  target: "shell.status",
  kind: "component",
  surfaces: ["*"],
  order: 1001,
  componentToken: "mobile.web.updating"
});

export default function getPlacements() {
  return registry.build();
}
