/**
 * Settings' two exports, as YAML to put in the proxy's config.yaml: a backup of the plugin settings
 * as the file holds them, and the draft as a policy. Both use one shape, the plugin settings under
 * `plugins.configs.quota-pilot`, where `policy` is the same policy the draft edits and the file
 * loader reads (docs/architecture.md, "Policy files").
 *
 * Pure: no React and no request. Neither export saves anything.
 */

import type { Effective } from '@/types/policy.gen';

/** Where the plugin settings sit in config.yaml. */
export const SETTINGS_PATH = ['plugins', 'configs', 'quota-pilot'] as const;

/** The four fields of the earlier format, which Plugin settings edits while no policy is there. */
export const FLAT_FIELDS = [
  'min_five_hour_left_percent',
  'fallback_map',
  'idle_poll_minutes',
  'context_lengths',
] as const;

/** Every key of the plugin settings the plugin reads; any other one there is the host's. */
export const SETTINGS_KEYS = ['policy', ...FLAT_FIELDS] as const;

/**
 * The plugin's own keys of the settings the proxy's file holds, exactly as read: a key left out
 * stays out, an empty or null one stays as it is, and nothing is normalized or filled with a
 * default. The host's other keys there, such as `enabled`, are left out.
 */
export function pluginSettings(subtree: Record<string, unknown>): Record<string, unknown> {
  const own: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(subtree, key)) own[key] = subtree[key];
  }
  return own;
}

// A key YAML reads as itself unquoted; anything else, or a word some parsers read as a boolean or
// null, is quoted.
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const READ_AS_OTHER = /^(true|false|null|yes|no|on|off|y|n)$/i;

const keyText = (key: string) =>
  PLAIN_KEY.test(key) && !READ_AS_OTHER.test(key) ? key : JSON.stringify(key);

const isContainer = (value: unknown): value is object =>
  value !== null && typeof value === 'object' && Object.keys(value).length > 0;

/** A scalar, or an empty list or mapping. A string is always quoted, so `off` stays a string. */
function scalar(value: unknown): string {
  if (Array.isArray(value)) return '[]';
  if (value !== null && typeof value === 'object') return '{}';
  return JSON.stringify(value) ?? 'null';
}

/** Block YAML for a JSON value, each line indented by `indent`. */
function block(value: object, indent: string): string {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (!isContainer(item)) return `${indent}- ${scalar(item)}`;
        if (Array.isArray(item)) return `${indent}-\n${block(item, `${indent}  `)}`;
        // A mapping item starts on the dash's line.
        return `${indent}- ${block(item, `${indent}  `).slice(indent.length + 2)}`;
      })
      .join('\n');
  }
  return Object.entries(value)
    .map(([key, item]) =>
      isContainer(item)
        ? `${indent}${keyText(key)}:\n${block(item, `${indent}  `)}`
        : `${indent}${keyText(key)}: ${scalar(item)}`
    )
    .join('\n');
}

/** The plugin settings as a YAML document, under `plugins.configs.quota-pilot`. */
export function settingsYaml(settings: Record<string, unknown>): string {
  const doc = SETTINGS_PATH.reduceRight<unknown>((inner, key) => ({ [key]: inner }), settings);
  return `${block(doc as object, '')}\n`;
}

/** The backup: the plugin's own keys of the settings the file holds, as read. */
export const backupYaml = (subtree: Record<string, unknown>) =>
  settingsYaml(pluginSettings(subtree));

/** The draft as the policy to put at `plugins.configs.quota-pilot.policy`. */
export const draftYaml = (draft: Effective) => settingsYaml({ policy: draft });
