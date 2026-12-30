import globals from "globals";

const SOURCE_FILES = "**/*.{js,mjs,cjs,ts,mts,cts,vue}";

const nodeConfig = Object.freeze([
  {
    files: [SOURCE_FILES],
    languageOptions: {
      globals: {
        ...globals.node
      }
    }
  },
  {
    files: ["**/*.{cjs,cts}"],
    languageOptions: {
      sourceType: "commonjs",
      globals: {
        ...globals.node
      }
    }
  }
]);

export { nodeConfig };
