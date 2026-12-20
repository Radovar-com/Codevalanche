import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
export default defineConfig({
  plugins: [svelte()],
  server: {
    watch: {
      // Vite 6 otherwise suppresses a second change within 50 ms, including
      // a source restore immediately after the first HMR render.
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 10 },
    },
  },
});
