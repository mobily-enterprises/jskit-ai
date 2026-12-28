import assert from "node:assert/strict";
import test from "node:test";
import { rewriteHeuristicGuideLinks, rewriteSkillGuideLinks } from "./build-agent-docs.mjs";

test("a bundled guide links the bundled guides by their reference names, and keeps a site link to one not bundled", () => {
  const from = "framework/typed-features.md";
  const cases = [
    // A site link, with and without its anchor and .md.
    ["[reads](/guide/framework/data-access#reads)", "[reads](data-access.md#reads)"],
    ["[setup](/guide/app-setup/database-layer.md)", "[setup](database-layer.md)"],
    // Relative to the linking guide's own folder.
    ["[client](./client-features.md#states)", "[client](client-features.md#states)"],
    ["[layer](../app-setup/database-layer.md#integration-test-databases)", "[layer](database-layer.md#integration-test-databases)"],
    // A bundled reference's own file name differs from its chapter's.
    ["[operations](/guide/framework/application-operations)", "[operations](app-operations.md)"],
    // A chapter that is not bundled stays as it was.
    ["[recipe](/guide/recipes/sending-email)", "[recipe](/guide/recipes/sending-email)"],
    ["[recipe](../recipes/sending-email.md#steps)", "[recipe](../recipes/sending-email.md#steps)"],
    // Other links are left alone.
    ["[site](https://example.test/guide/framework/data-access)", "[site](https://example.test/guide/framework/data-access)"],
    // The pattern library and the heuristics point at their bundled copies.
    ["[the source pattern library](/patterns/)", "[bundled source pattern index](pattern-index.md)"],
    ["[Source Pattern](/patterns/)", "[bundled source pattern index](pattern-index.md)"],
    [
      "[heuristics](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/heuristics/INDEX.md)",
      "[heuristics](heuristics/INDEX.md)"
    ]
  ];
  for (const [source, bundled] of cases) assert.equal(rewriteSkillGuideLinks(source, from), bundled, source);
  assert.equal(
    rewriteSkillGuideLinks("See [reads](/guide/framework/data-access) and [recipe](/guide/recipes/x).", from),
    "See [reads](data-access.md) and [recipe](/guide/recipes/x)."
  );
});

test("a bundled heuristic links a bundled guide's reference, and the published chapter of one not bundled", () => {
  assert.equal(
    rewriteHeuristicGuideLinks("[rules](../site/guide/framework/typed-features.md#test-files-run-in-parallel)"),
    "[rules](../typed-features.md#test-files-run-in-parallel)"
  );
  assert.equal(rewriteHeuristicGuideLinks("[ops](../site/guide/framework/application-operations.md)"), "[ops](../app-operations.md)");
  assert.equal(
    rewriteHeuristicGuideLinks("[recipe](../site/guide/recipes/sending-email.md#steps)"),
    "[recipe](https://mobily-enterprises.github.io/jskit-ai/guide/recipes/sending-email#steps)"
  );
  assert.equal(rewriteHeuristicGuideLinks("[other](./ui-routing.md)"), "[other](./ui-routing.md)");
});
