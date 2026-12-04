import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

// The tests of this config answer /api in the page themselves; vite.pass.config.mjs and vite.strict.config.mjs put a
// real auth server behind it.
export default defineConfig({
  root: fileURLToPath(new URL("./", import.meta.url)),
  // The auth-surface pattern's pages and view wrappers import the app's own files through "@/", as in an app.
  resolve: { alias: { "@": fileURLToPath(new URL("../../patterns/auth-surface/example/src", import.meta.url)) } },
  plugins: [vue()],
  server: { host: "127.0.0.1", strictPort: true }
});
