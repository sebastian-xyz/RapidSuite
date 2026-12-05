import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import type { Language } from '../types/apps';
import de from './locales/de.json';
import en from './locales/en.json';

export const SUPPORTED_LANGUAGES: readonly Language[] = ['en', 'de'];

/** Resolves the initial UI language from a saved preference or the OS locale. */
export function resolveLanguage(
  saved: Language | null,
  navigatorLanguage: string | undefined = typeof navigator !== 'undefined'
    ? navigator.language
    : undefined,
): Language {
  if (saved === 'de' || saved === 'en') {
    return saved;
  }
  if (navigatorLanguage?.toLowerCase().startsWith('de')) {
    return 'de';
  }
  return 'en';
}

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    de: { translation: de },
  },
  lng: resolveLanguage(null),
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false,
  },
});

export default i18n;
