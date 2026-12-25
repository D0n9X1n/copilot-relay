import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  target: "es2022",
  platform: "node",
  sourcemap: true,
  clean: true,
  removeNodeProtocol: false,
  // tsdown bundles an imported package that is not in `dependencies`. gpt-tokenizer is a dev
  // dependency so that dist/ holds only the encodings src/lib/tokenizer.ts imports, in files
  // loaded on demand. Its MIT license must ship with the copied code.
  copy: [{ from: "node_modules/gpt-tokenizer/LICENSE", to: "dist/gpt-tokenizer-LICENSE" }],
  env: {
    NODE_ENV: "production",
  },
})
