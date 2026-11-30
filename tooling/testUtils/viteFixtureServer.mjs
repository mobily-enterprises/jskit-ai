// Serves one browser fixture on the port startViteFixture chose, then says so (WARM_LINE).
//
// By default it builds the fixture once, as `NODE_ENV=development vite build` does (Vue's development build, its
// warnings included), into the cache directory startViteFixture chose, and serves the build as `vite preview` does, the
// config's proxy and preview middleware included: a page load fetches its document and a few files. Served by the dev
// server instead, a page load fetched every module of the app's source (about 320 for the assistant settings pane), and
// Chromium and Playwright spent about 3 s of CPU on them each time: 4.5 s page loads with six browser files at once, past
// a page load's limit on a loaded machine. The build takes less time than the dev server's warm-up below.
//
// "dev" serves the fixture as `vite --config <file> --port <port>` does, for a test of the dev server itself.
import path from "node:path";
import process from "node:process";
import { build, createServer, preview } from "vite";

const WARM_LINE = "jskit fixture server warm";

const [configFile, port, cacheDir, serving = "build"] = process.argv.slice(2);

if (serving === "dev") {
  await serveDevelopment();
} else {
  await serveBuild();
}
console.log(WARM_LINE);

async function serveBuild() {
  process.env.NODE_ENV = "development";
  const outDir = path.join(cacheDir, "build");
  const shared = { configFile, cacheDir, mode: "development", clearScreen: false };
  await build({
    ...shared,
    logLevel: "warn",
    build: { outDir, emptyOutDir: true, minify: false, reportCompressedSize: false }
  });
  const server = await preview({ ...shared, build: { outDir }, preview: { port: Number(port) } });
  server.printUrls();
}

async function serveDevelopment() {
  const server = await createServer({
    configFile,
    cacheDir,
    clearScreen: false,
    server: { port: Number(port) }
  });

  await server.listen();
  server.printUrls();

  // A cold server transforms the app's modules and optimizes its dependencies while the first page load asks for them,
  // inside a test's first navigation: 2-4 s on an idle machine, past a navigation's limit on a loaded one. The server
  // transforms them here instead: the page's module scripts, then every module each transformed one imports, the
  // optimized dependencies among them. Neither the page request nor Vite's warmupRequest reaches them on its own (Vite
  // pre-transforms no script from the page, and only part of the imports below one). A module that fails to transform
  // is left for the page to report, as it would without this.
  const client = server.environments.client;
  const warmed = new Set();
  async function warm(url) {
    if (warmed.has(url)) return;
    warmed.add(url);
    try {
      await client.transformRequest(url);
    } catch {
      return;
    }
    const module = await client.moduleGraph.getModuleByUrl(url);
    await Promise.all([...(module?.importedModules ?? [])].map((imported) => warm(imported.url)));
  }
  const page = await (await fetch(server.resolvedUrls.local[0], { headers: { accept: "text/html" } })).text();
  await Promise.all([...page.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/gu)].map((match) => warm(match[1])));
}
