/** All entries run the named framework's real development server. */
export const fixtureCases = [
  { id: 'vite-react', framework: 'Vite React', directory: 'vite-react', bin: 'vite/bin/vite.js', args: ['--host', '127.0.0.1', '--port', '{port}', '--strictPort'], editFile: 'src/App.jsx', hmr: true },
  { id: 'vite-vue', framework: 'Vite Vue', directory: 'vite-vue', bin: 'vite/bin/vite.js', args: ['--host', '127.0.0.1', '--port', '{port}', '--strictPort'], editFile: 'src/App.vue', hmr: true },
  { id: 'vite-svelte', framework: 'Vite Svelte', directory: 'vite-svelte', bin: 'vite/bin/vite.js', args: ['--host', '127.0.0.1', '--port', '{port}', '--strictPort'], editFile: 'src/App.svelte', hmr: true },
  { id: 'next', framework: 'Next.js', directory: 'next', bin: 'next/dist/bin/next', args: ['dev', '--hostname', '127.0.0.1', '--port', '{port}'], editFile: 'components/MatrixPage.jsx', hmr: true },
  { id: 'astro', framework: 'Astro', directory: 'astro', bin: 'astro/astro.js', args: ['dev', '--host', '127.0.0.1', '--port', '{port}'], editFile: 'src/scripts/matrix-value.js', hmr: true, updateMode: 'hmr', liveReloadFile: 'src/components/MatrixPage.astro' },
  { id: 'remix', framework: 'Remix', directory: 'remix', bin: '@remix-run/dev/dist/cli.js', args: ['vite:dev', '--host', '127.0.0.1', '--port', '{port}', '--strictPort'], editFile: 'app/components/MatrixPage.jsx', hmr: true, transport: 'native-relay-contract' },
];
