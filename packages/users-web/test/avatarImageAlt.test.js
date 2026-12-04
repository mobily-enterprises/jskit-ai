import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The picture in an avatar beside a name is decorative: a screen reader already reads the name, so the picture has an
// empty alt and is skipped, rather than read as an unnamed image.
const SOURCE = readFileSync(new URL("../src/client/components/AccountSettingsClientElement.vue", import.meta.url), "utf8");

test("each avatar picture in AccountSettingsClientElement.vue has an empty alt", () => {
  const images = [...SOURCE.matchAll(/<v-avatar\b[\s\S]*?<\/v-avatar>/gu)].flatMap(([avatar]) => avatar.match(/<v-img\b[^>]*>/gu) || []);
  assert.ok(images.length > 0, "the component draws an avatar picture");
  for (const image of images) assert.match(image, /\salt=""/u, image);
});
