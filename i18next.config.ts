import { defineConfig } from 'i18next-cli';

export default defineConfig({
  locales: ['en', 'de'],
  extract: {
    input: ['src/**/*.{ts,tsx}', '!src/**/*.test.{ts,tsx}', '!src/test/**'],
    output: 'src/i18n/locales/{{language}}.json',
    defaultNS: 'translation',
    nsSeparator: false,
    keySeparator: '.',
    removeUnusedKeys: false,
  },
});
