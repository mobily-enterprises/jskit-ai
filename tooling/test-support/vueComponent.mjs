import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { compileScript, parse } from "@vue/compiler-sfc";

// A Vue single-file component imported in a Node test, its template compiled into its script, with the modules it
// imports replaced by stand-ins: what a render test needs to draw a screen with Vue's server renderer, without a
// browser or the packages the screen would reach.

/**
 * @param {URL} file The component's file.
 * @param {Record<string, string>} stubs Each import specifier the component writes, and the module source that stands in
 *   for it.
 */
async function importComponent(file, stubs) {
  const url = file.href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === url && Object.hasOwn(stubs, specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(loadUrl, context, nextLoad) {
      if (loadUrl !== url) return nextLoad(loadUrl, context);
      const { descriptor } = parse(readFileSync(file, "utf8"));
      const id = path.basename(file.pathname, ".vue");
      return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id, inlineTemplate: true }).content };
    }
  });
  try {
    return (await import(url)).default;
  } finally {
    hooks.deregister();
  }
}

export { importComponent };
