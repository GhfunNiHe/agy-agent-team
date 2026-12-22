import { z } from 'zod/v4';
import { ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS } from './contract.js';

export const uiAvatarPng = z.string().min(4).max(AVATAR_PACK_LIMITS.pngBase64Chars).regex(/^[A-Za-z0-9+/]+={0,2}$/u);

/** Shared upload payload; the MCP view adds its own view token. */
export const avatarUploadArgs = z.strictObject({
  scope: z.enum(['workspace', 'global']).default('global'),
  pack_id: z.string().regex(AVATAR_PACK_ID_PATTERN), pack_name: z.string().min(1).max(128).optional(),
  avatar_key: z.string().regex(AVATAR_KEY_PATTERN),
  label: z.string().min(1).max(128), accent: z.string().regex(/^#[0-9a-f]{6}$/iu),
  display_mode: z.enum(['portrait', 'sprite']), rendering: z.enum(['smooth', 'pixelated']),
  png: uiAvatarPng, pixelate: z.boolean().optional(),
  sprites: z.partialRecord(z.enum(ACTIVITY_STATES), z.strictObject({
    png: uiAvatarPng, frames: z.int().min(2).max(16), fps: z.number().min(1).max(30),
  })).optional(),
});
