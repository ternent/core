import { defineConfig } from "vite-plus";
import base from "../../vite.config.base.js";

export default defineConfig({
  ...base,
  pack: {
    ...base.pack,
    entry: { index: "src/index.ts", "adapters/solid": "src/adapters/solid.ts" },
  },
});
