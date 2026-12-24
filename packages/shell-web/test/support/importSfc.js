import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { compileScript, parse } from "@vue/compiler-sfc";

// Imports single-file components compiled to plain modules, each resolving an import that `stubFor(specifier)` answers
// with a URL to that URL instead. A stub given as a data: URL imports Vue as this package does.
async function importSfcs(urls, stubFor = () => null) {
  const sfcUrls = new Set(urls);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith("data:")) return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      const stubUrl = sfcUrls.has(context.parentURL) ? stubFor(specifier) : null;
      if (stubUrl) return { url: stubUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!sfcUrls.has(url)) return nextLoad(url, context);
      const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
      return { format: "module", shortCircuit: true,
        source: compileScript(descriptor, { id: url, inlineTemplate: true }).content };
    }
  });
  try {
    return await Promise.all(urls.map(async (url) => (await import(url)).default));
  } finally {
    hooks.deregister();
  }
}

export { importSfcs };
