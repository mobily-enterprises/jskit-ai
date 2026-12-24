import { normalizeLowerText, normalizeObject } from "../support/normalize.js";

function normalizeSurfacePagesRoot(pagesRootLike) {
  const rawPagesRoot = String(pagesRootLike || "").trim();
  if (!rawPagesRoot || rawPagesRoot === "/") {
    return "";
  }

  return rawPagesRoot
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

function normalizeRouteSegment(segmentLike) {
  const segment = String(segmentLike || "").trim();
  if (!segment) {
    return "";
  }

  const dynamicMatch = segment.match(/^\[([^\]]+)\]$/);
  if (dynamicMatch) {
    const paramName = String(dynamicMatch[1] || "").trim();
    if (!paramName) {
      return "";
    }
    return `:${paramName}`;
  }

  return segment;
}

function deriveSurfaceRouteBaseFromPagesRoot(pagesRootLike) {
  const normalizedPagesRoot = normalizeSurfacePagesRoot(pagesRootLike);
  if (!normalizedPagesRoot) {
    return "/";
  }

  const segments = normalizedPagesRoot
    .split("/")
    .map((segment) => normalizeRouteSegment(segment))
    .filter(Boolean);

  if (segments.length < 1) {
    return "/";
  }
  return `/${segments.join("/")}`;
}

function createSurfaceRegistry(options = {}) {
  const rawSurfaces = options.surfaces;
  if (!rawSurfaces || typeof rawSurfaces !== "object") {
    throw new Error("createSurfaceRegistry requires a surfaces object.");
  }

  const normalizedEntries = Object.entries(rawSurfaces)
    .map(([key, value]) => {
      const sourceDefinition = normalizeObject(value);
      const normalizedId = normalizeLowerText(sourceDefinition.id || key);
      if (!normalizedId) {
        return null;
      }

      const pagesRoot = normalizeSurfacePagesRoot(sourceDefinition.pagesRoot);
      if (
        !Object.prototype.hasOwnProperty.call(sourceDefinition, "pagesRoot") &&
        pagesRoot === ""
      ) {
        throw new Error(`Surface "${normalizedId}" requires pagesRoot (use "" for root).`);
      }

      return [
        normalizedId,
        Object.freeze({
          ...sourceDefinition,
          id: normalizedId,
          pagesRoot,
          routeBase: deriveSurfaceRouteBaseFromPagesRoot(pagesRoot),
          enabled: sourceDefinition.enabled !== false
        })
      ];
    })
    .filter(Boolean);

  if (normalizedEntries.length < 1) {
    throw new Error("createSurfaceRegistry requires at least one surface definition.");
  }

  const SURFACE_REGISTRY = Object.freeze(Object.fromEntries(normalizedEntries));
  const fallbackSurfaceId = normalizedEntries[0][0];
  const requestedDefaultSurfaceId = normalizeLowerText(options.defaultSurfaceId);
  const DEFAULT_SURFACE_ID = Object.hasOwn(SURFACE_REGISTRY, requestedDefaultSurfaceId)
    ? requestedDefaultSurfaceId
    : fallbackSurfaceId;

  function resolveRegisteredSurfaceId(value) {
    const normalized = normalizeLowerText(value);
    // Own keys only: "constructor" or "__proto__" is no surface.
    if (Object.hasOwn(SURFACE_REGISTRY, normalized)) {
      return normalized;
    }

    return DEFAULT_SURFACE_ID;
  }

  function resolveSurfacePagesRoot(surfaceId) {
    return SURFACE_REGISTRY[resolveRegisteredSurfaceId(surfaceId)]?.pagesRoot || "";
  }

  function resolveSurfaceRouteBase(surfaceId) {
    return SURFACE_REGISTRY[resolveRegisteredSurfaceId(surfaceId)]?.routeBase || "/";
  }

  function listSurfaceDefinitions() {
    return Object.values(SURFACE_REGISTRY);
  }

  return Object.freeze({
    SURFACE_REGISTRY,
    DEFAULT_SURFACE_ID,
    resolveRegisteredSurfaceId,
    resolveSurfacePagesRoot,
    resolveSurfaceRouteBase,
    listSurfaceDefinitions
  });
}

export {
  createSurfaceRegistry,
  normalizeLowerText as normalizeSurfaceId,
  normalizeSurfacePagesRoot,
  deriveSurfaceRouteBaseFromPagesRoot
};
