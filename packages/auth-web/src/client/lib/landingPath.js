import {
  readPlacementSurfaceConfig,
  resolveSurfaceRootPathFromPlacementContext
} from "@jskit-ai/shell-web/client/placement";

/**
 * Where a sign-in lands without a usable returnTo (none, or one refused as foreign or as a sign-in loop, as after a
 * sign-out): the app's `fallbackReturnTo`, else the root of its default surface (`config.surfaceDefaultId`), its own
 * screens even where its web root `/` is a website; `/` when it places no surface, or when that root names a parameter.
 * @param {Record<string, any> | null} placementContext
 * @param {string} fallbackReturnTo
 */
function landingPath(placementContext, fallbackReturnTo) {
  const named = String(fallbackReturnTo || "").trim();
  if (named) return named;
  const root = resolveSurfaceRootPathFromPlacementContext(placementContext, readPlacementSurfaceConfig(placementContext).defaultSurfaceId);
  return root.includes("/:") ? "/" : root;
}

export { landingPath };
