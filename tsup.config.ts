import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["server/index.ts", "server/cli.ts"],
  outDir: "dist/server",
  format: ["esm"],
  platform: "node",
  target: "node26",
  clean: true,
  sourcemap: true,
  splitting: false,
  dts: false,
  external: ["better-sqlite3"],
});
