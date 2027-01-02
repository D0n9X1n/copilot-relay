import { fileURLToPath } from "node:url"

import { defineConfig } from "tsdown"

const cittyColors = fileURLToPath(new URL("src/lib/citty-colors.ts", import.meta.url))

export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  target: "es2022",
  platform: "node",
  clean: true,
  removeNodeProtocol: false,
  // citty goes into the build, so that an install does not load consola, which citty imports to print
  // with. src/lib/help.ts prints instead; the stand-in has only what citty's help text needs.
  noExternal: ["citty"],
  alias: {
    "consola/utils": cittyColors,
    consola: cittyColors,
  },
  copy: [
    { from: "node_modules/citty/LICENSE", to: "dist/citty.LICENSE" },
    { from: "src/status-icon", to: "dist/status-icon" },
  ],
  env: {
    NODE_ENV: "production",
  },
})
