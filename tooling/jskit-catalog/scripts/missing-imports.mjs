// jskit check's import part: not yet written.

async function checkMissingImports() {
  return { ok: true, findings: [], files: 0, imports: 0, modules: 0, unknown: 0, unread: [], skipped: [] };
}

function formatMissingImportsReport() {
  return "";
}

export { checkMissingImports, formatMissingImportsReport };
