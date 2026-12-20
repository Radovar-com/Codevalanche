import { defineConfig } from 'astro/config';
export default defineConfig({
  devToolbar: { enabled: false },
  vite: {
    server: {
      watch: {
        // Vite 6 drops repeat change events within 50 ms. Observe completed
        // writes so a rapid source restore receives its own HMR update.
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 10 },
      },
    },
  },
});
