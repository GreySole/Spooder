/**
 * What a plugin says it needs from a connected service, declared in its package.json (or the
 * manifest a release build carries):
 *
 *   "permissions": {
 *     "twitch": [{ "scope": "channel:manage:clips", "account": "broadcaster", "reason": "..." }]
 *   }
 *
 * The core only collects these. What a scope means, whether it has been granted and how to ask
 * for it is the business of the module that owns the service.
 */
export interface PluginPermission {
  scope: string;
  account: string;
  reason: string;
}

export type PluginPermissions = { [provider: string]: PluginPermission[] };

/** Plugin metadata is third-party input, so anything not shaped as above is dropped. */
export function parsePluginPermissions(raw: unknown): PluginPermissions {
  const result: PluginPermissions = {};
  if (!raw || typeof raw !== 'object') {
    return result;
  }
  for (const [provider, list] of Object.entries(raw as { [key: string]: unknown })) {
    if (!Array.isArray(list)) {
      continue;
    }
    const parsed = list
      .filter((p) => typeof p?.scope === 'string' && /^[a-z_]+(:[a-z_]+)+$/.test(p.scope))
      .map((p) => ({
        scope: p.scope as string,
        account: typeof p.account === 'string' ? p.account : 'broadcaster',
        reason: typeof p.reason === 'string' ? p.reason.slice(0, 200) : '',
      }));
    if (parsed.length) {
      result[provider] = parsed;
    }
  }
  return result;
}
