function resolveSeverityColor(severity = "error") {
  const normalized = String(severity || "error").trim().toLowerCase();
  if (normalized === "info") {
    return "info";
  }
  if (normalized === "success") {
    return "success";
  }
  if (normalized === "warning") {
    return "warning";
  }
  return "error";
}

function resolveSeverityIcon(severity = "error") {
  const normalized = String(severity || "error").trim().toLowerCase();
  if (normalized === "info") {
    return "$info";
  }
  if (normalized === "success") {
    return "$success";
  }
  return "$warning";
}

function resolveTimeout(entry) {
  if (!entry) {
    return -1;
  }
  if (entry.persist) {
    return -1;
  }
  return 5000;
}

function actionsFor(entry) {
  return entry ? [entry.action, ...entry.additionalActions].filter(Boolean) : [];
}

// Banners sit just below a top app bar, in a top layout item of their own height, so the page's content starts below
// them as it starts below the app bar. A surface without one (sign-in pages) has no app bar to sit under, so the
// banners join the page flow above the content instead. Neither covers the content. `top` is where the banners start:
// the height of the top app bar, 0 without one.
function resolveBannerPlacement(top = 0) {
  return Object.freeze({ inline: !(Number(top) > 0) });
}

// A form shows a field's refusal beside the field. A reported refusal is already in front of the person when every
// field error it carries (`fieldErrors`, with a message) is on a field the screen shows (`fieldsShown`), so a snackbar
// would only say it again. One with a field error the screen does not show, or with none, is not.
function showsOnFields(event) {
  const refusedFields = Object.entries(event?.fieldErrors || {})
    .filter(([, message]) => String(message || "").trim())
    .map(([field]) => field);
  const fieldsShown = new Set(Array.isArray(event?.fieldsShown) ? event.fieldsShown : []);
  return refusedFields.length > 0 && refusedFields.every((field) => fieldsShown.has(field));
}

export {
  actionsFor,
  resolveBannerPlacement,
  resolveSeverityColor,
  resolveSeverityIcon,
  resolveTimeout,
  showsOnFields
};
