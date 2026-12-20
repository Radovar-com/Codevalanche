import { defineConfig } from "vite";

export default defineConfig({
  server: {
    watch: { awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 10 } },
  },
});
