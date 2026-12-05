import { describe, expect, it } from 'vitest';

import { resolveLanguage } from './index';
import de from './locales/de.json';
import en from './locales/en.json';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      Object.assign(result, flattenKeys(value as Record<string, unknown>, fullKey));
    } else if (typeof value === 'string') {
      result[fullKey] = value;
    }
  }
  return result;
}

describe('translations', () => {
  const enEntries = flattenKeys(en);
  const deEntries = flattenKeys(de);

  it('has identical keys in en.json and de.json', () => {
    expect(Object.keys(deEntries).sort()).toEqual(Object.keys(enEntries).sort());
  });

  it('has no empty translation values', () => {
    for (const [key, value] of Object.entries(enEntries)) {
      expect(value.trim(), `en.${key} must not be empty`).not.toBe('');
    }
    for (const [key, value] of Object.entries(deEntries)) {
      expect(value.trim(), `de.${key} must not be empty`).not.toBe('');
    }
  });

  it('resolves language from saved preference or OS locale', () => {
    expect(resolveLanguage('de', 'en-US')).toBe('de');
    expect(resolveLanguage('en', 'de-DE')).toBe('en');
    expect(resolveLanguage(null, 'de-AT')).toBe('de');
    expect(resolveLanguage(null, 'fr-FR')).toBe('en');
    expect(resolveLanguage(null, undefined)).toBe('en');
  });
});
