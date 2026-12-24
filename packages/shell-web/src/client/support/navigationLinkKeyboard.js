// Space activates a shell navigation link once, as a native button does: a held key's repeated keydowns only keep the
// page from scrolling.
function activateShellNavigationLinkOnSpace(event) {
  if (event.key !== " ") {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) {
    return;
  }
  event.currentTarget.click();
}

export { activateShellNavigationLinkOnSpace };
