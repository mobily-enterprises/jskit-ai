import { normalizeText } from "./normalize.js";

function normalizePermissionList(value) {
  const source = Array.isArray(value) ? value : [value];
  const unique = new Set();

  for (const entry of source) {
    const normalizedEntry = normalizeText(entry);
    if (!normalizedEntry) {
      continue;
    }
    unique.add(normalizedEntry);
  }

  return [...unique];
}

function hasPermission(permissionSet = [], permission = "") {
  const requiredPermission = normalizeText(permission);
  if (!requiredPermission) {
    return true;
  }

  const permissions = normalizePermissionList(permissionSet);
  if (permissions.includes("*") || permissions.includes(requiredPermission)) {
    return true;
  }

  for (const grantedPermission of permissions) {
    if (!grantedPermission.endsWith(".*")) {
      continue;
    }

    const wildcardNamespace = grantedPermission.slice(0, -2);
    if (!wildcardNamespace) {
      continue;
    }

    if (requiredPermission.startsWith(`${wildcardNamespace}.`)) {
      return true;
    }
  }

  return false;
}

/**
 * What an actor's permissions lack for a requirement that names permissions: null
 * when they satisfy it; under "all", the first missing permission; under "any",
 * the required permissions, none of which it has.
 * @param {"all" | "any"} mode
 * @param {ReadonlyArray<string>} requiredPermissions
 * @param {ReadonlyArray<string>} actorPermissions
 * @returns {{ permission: string } | { requiredPermissions: ReadonlyArray<string> } | null}
 */
function missingPermissionDetails(mode, requiredPermissions, actorPermissions) {
  if (mode === "all") {
    const permission = requiredPermissions.find((entry) => !hasPermission(actorPermissions, entry));
    return permission === undefined ? null : { permission };
  }
  return requiredPermissions.some((entry) => hasPermission(actorPermissions, entry)) ? null : { requiredPermissions };
}

/**
 * Why a requirement's permission list would let every signed-in caller through, or "" when it would not: a list
 * that a mode other than "all" or "any" never checks, or "all" or "any" with no permission to check.
 * @param {string} mode
 * @param {ReadonlyArray<string>} permissions
 * @param {{ listed: string, requireKey: string, listKey: string }} names How the messages name the requirement's list
 *   (`requireAuth options list`), its mode (`requireAuth options.require`) and its list's key (`options.permissions`).
 * @returns {string}
 */
function uncheckedPermissionListMessage(mode, permissions, { listed, requireKey, listKey }) {
  const listChecked = mode === "all" || mode === "any";
  if (!listChecked && permissions.length > 0) {
    return `${listed} permissions that require "${mode}" never checks: ` +
      `set require: "all" or require: "any" to check them, or remove ${listKey}.`;
  }
  if (listChecked && permissions.length < 1) {
    return `${requireKey} "${mode}" needs at least one permission in ${listKey}; ` +
      'without one any signed-in caller would pass. Name the permissions, or use require: "authenticated".';
  }
  return "";
}

export {
  normalizePermissionList,
  hasPermission,
  missingPermissionDetails,
  uncheckedPermissionListMessage
};
