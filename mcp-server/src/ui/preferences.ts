import { z } from 'zod/v4';
import { ConfigFiles } from '../state-files.js';
import { TeamError } from '../types.js';

export type UiLocale = 'zh-CN' | 'en';
export type LocalePreference = 'auto' | UiLocale;
export type UiPreferences = { schemaVersion: 1; locale: LocalePreference };

const FILE_NAME = 'ui-preferences.json';
export const uiPreferencesGetArgs = z.strictObject({});
export const uiPreferencesSaveArgs = z.strictObject({ locale: z.enum(['auto', 'zh-CN', 'en']) });
const uiPreferencesSchema = uiPreferencesSaveArgs.extend({ schemaVersion: z.literal(1) });

export function readUiPreferences(home?: string): UiPreferences {
  const raw = new ConfigFiles('global', undefined, home).read(FILE_NAME);
  if (raw === null) return { schemaVersion: 1, locale: 'auto' };
  const parsed = uiPreferencesSchema.safeParse(raw);
  if (!parsed.success) throw new TeamError('TEAM_INVALID_ARGUMENT', 'Invalid UI preferences.');
  return parsed.data;
}

export async function saveUiPreferences(input: unknown, home?: string): Promise<UiPreferences> {
  const parsed = uiPreferencesSaveArgs.safeParse(input);
  if (!parsed.success) throw new TeamError('TEAM_INVALID_ARGUMENT', 'Invalid UI preference selection.');
  const preferences: UiPreferences = { schemaVersion: 1, locale: parsed.data.locale };
  // A complete selection can repair corrupt contents; ConfigFiles still requires a private regular file.
  await new ConfigFiles('global', undefined, home).update(FILE_NAME, () => preferences, { replace: true });
  return preferences;
}
