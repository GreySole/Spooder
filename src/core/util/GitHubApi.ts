// The few GitHub REST and OAuth calls the developer tools make. See ReleaseService and
// DevAccountService.

const API = 'https://api.github.com';

/** repo: private repos, releases, creating repos. workflow: pushing .github/workflows files. */
export const GITHUB_SCOPES = 'repo workflow';

export class GitHubError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export interface GitHubRepoInfo {
  full_name: string;
  html_url: string;
  clone_url: string;
  permissions?: { push?: boolean; admin?: boolean };
}

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

async function request<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(API + path, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Spooder',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) {
    const details = (data?.errors ?? [])
      .map((e: any) => e.message ?? e.code)
      .filter(Boolean)
      .join(', ');
    throw new GitHubError(
      `GitHub: ${data?.message ?? res.statusText}${details ? ` (${details})` : ''}`,
      res.status,
    );
  }
  return data as T;
}

const orNull = <T>(promise: Promise<T>) =>
  promise.catch((e) => {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  });

export const getUser = (token: string) => request<{ login: string; id: number }>(token, 'GET', '/user');

export const getRepo = (token: string, owner: string, repo: string) =>
  orNull(request<GitHubRepoInfo>(token, 'GET', `/repos/${owner}/${repo}`));

export const getReleaseByTag = (token: string, owner: string, repo: string, tag: string) =>
  orNull(request<{ html_url: string }>(token, 'GET', `/repos/${owner}/${repo}/releases/tags/${tag}`));

/** The tag must already exist on GitHub, or this creates one on the default branch. */
export const createRelease = (token: string, owner: string, repo: string, tag: string, notes: string) =>
  request<{ html_url: string }>(token, 'POST', `/repos/${owner}/${repo}/releases`, {
    tag_name: tag,
    name: tag,
    body: notes,
  });

export const createUserRepo = (token: string, name: string, isPrivate: boolean, description?: string) =>
  request<GitHubRepoInfo>(token, 'POST', '/user/repos', { name, private: isPrivate, description });

// ------------------------------------------------------------------ OAuth device flow

async function oauth<T>(url: string, body: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Spooder' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new GitHubError(
      res.status === 404 ? 'GitHub does not recognise that OAuth client ID.' : `GitHub: ${res.statusText}`,
      res.status,
    );
  }
  return data as T;
}

export const startDeviceCode = (clientId: string) =>
  oauth<DeviceCode & { error?: string; error_description?: string }>('https://github.com/login/device/code', {
    client_id: clientId,
    scope: GITHUB_SCOPES,
  });

/** What GitHub sends back with a new token. The expiry fields are absent for long-lived tokens. */
export interface TokenResponse {
  access_token?: string;
  /** Seconds. Present when the OAuth app has "Expire user access tokens" on. */
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

/**
 * Trades a refresh token for a new access token. A token from the device flow needs no client
 * secret to refresh. GitHub rotates the refresh token: the one sent here stops working.
 */
export const refreshAccessToken = (clientId: string, refreshToken: string) =>
  oauth<TokenResponse>('https://github.com/login/oauth/access_token', {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

export const pollDeviceCode = (clientId: string, deviceCode: string) =>
  oauth<TokenResponse>(
    'https://github.com/login/oauth/access_token',
    {
      client_id: clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    },
  );
