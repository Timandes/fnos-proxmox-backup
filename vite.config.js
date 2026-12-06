import {defineConfig} from 'vite';

export default defineConfig(({mode}) => ({
  base: './',
  build: {outDir: mode === 'fnos' ? 'dist-fnos' : 'dist'},
  server: {proxy: {'/api': 'http://127.0.0.1:4173'}},
}));
