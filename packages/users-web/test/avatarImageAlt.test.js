import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// An avatar's picture is decorative: a name is beside it, or it previews the person's own picture. It has an empty alt
// and is skipped, rather than read as an unnamed image (axe "image-alt"). The pattern's copy is what apps start from.
const FILES = [
  "../src/client/components/AccountSettingsClientElement.vue",
  "../src/client/components/ProfileClientElement.vue",
  "../patterns/account-settings/example/src/components/account/settings/AccountSettingsProfileSection.vue"
];

for (const file of FILES) {
  test(`each avatar picture in ${file.split("/").at(-1)} has an empty alt`, () => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const images = [...source.matchAll(/<v-avatar\b[\s\S]*?<\/v-avatar>/gu)].flatMap(([avatar]) => avatar.match(/<v-img\b[^>]*>/gu) || []);
    assert.ok(images.length > 0, `${file} draws an avatar picture`);
    for (const image of images) assert.match(image, /\salt=""/u, image);
  });
}
