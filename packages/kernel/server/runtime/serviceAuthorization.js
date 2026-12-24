import {
  normalizeObject,
  normalizeOpaqueId,
  normalizeText,
  isRecord
} from "../../shared/support/normalize.js";
import {
  missingPermissionDetails,
  normalizePermissionList,
  uncheckedPermissionListMessage
} from "../../shared/support/permissions.js";
import { AppError } from "./errors.js";
import { resolveActor } from "../actions/actionContributorHelpers.js";

const AUTH_REQUIRE_MODES = new Set(["none", "authenticated", "all", "any"]);

function resolveServiceContext(source = {}) {
  const payload = normalizeObject(source);

  if (isRecord(payload.context)) {
    return payload.context;
  }

  if (isRecord(payload.actionContext)) {
    return payload.actionContext;
  }

  return payload;
}

function resolveRequireMode(value) {
  const mode = normalizeText(value || "authenticated").toLowerCase();
  if (!AUTH_REQUIRE_MODES.has(mode)) {
    throw new TypeError("requireAuth options.require must be one of: none, authenticated, all, any.");
  }
  return mode;
}

function normalizeRequireAuthOptions(options = {}) {
  const source = normalizeObject(options);
  const mode = resolveRequireMode(source.require);
  const permissions = normalizePermissionList(source.permissions);
  const uncheckedList = uncheckedPermissionListMessage(mode, permissions, {
    listed: "requireAuth options list",
    requireKey: "requireAuth options.require",
    listKey: "options.permissions"
  });
  if (uncheckedList) {
    throw new TypeError(uncheckedList);
  }

  return Object.freeze({
    require: mode,
    permissions: Object.freeze(permissions),
    message: normalizeText(source.message),
    code: normalizeText(source.code)
  });
}

function requireAuthenticatedActor(context = {}, options = {}) {
  const actor = normalizeObject(resolveActor(context));
  const actorId = normalizeOpaqueId(actor.id);

  if (actorId == null) {
    throw new AppError(401, options.message || "Authentication required.", {
      code: options.code || "AUTHENTICATION_REQUIRED"
    });
  }

  return {
    ...actor,
    id: actorId
  };
}

function requireAuth(source = {}, options = {}) {
  const context = resolveServiceContext(source);
  const settings = normalizeRequireAuthOptions(options);
  const mode = settings.require;

  if (mode === "none") {
    return null;
  }

  const actor = requireAuthenticatedActor(context, settings);

  if (mode === "authenticated") {
    return actor;
  }

  const requiredPermissions = settings.permissions;
  if (requiredPermissions.length < 1) {
    return actor;
  }
  const missing = missingPermissionDetails(mode, requiredPermissions, normalizePermissionList(context.permissions));
  if (missing) {
    throw new AppError(403, settings.message || "Forbidden.", {
      code: settings.code || "PERMISSION_DENIED",
      details: missing
    });
  }

  return actor;
}

export { requireAuth };
