import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/index.ts', 'acp-extension': 'src/pi-rpc/acp-extension.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  sourcemap: true,
  clean: true,
  dts: false,
  splitting: false,
  minify: false,
  banner: {
    js: '#!/usr/bin/env node'
  }
})
