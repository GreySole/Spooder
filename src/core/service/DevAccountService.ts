import crypto from 'crypto';
import fs from 'fs-extra';
import path from 'path';
import { userDir } from '../../Types';
import * as GitHub from '../util/GitHubApi';

// Developer options: whether the developer tools are on, the passphrase that guards them, and
// the owner's GitHub sign-in.
//
// The Web UI has no login on the local network, so this is what stops someone else on it from
// releasing with the owner's account. The tools are off until switched on with a passphrase,
// and the GitHub token is stored encrypted with a key derived from it - so a copy of the file
// is useless without the passphrase, and "Reset" (which needs none) can only destroy the token,
// never reveal it. Unlocking gives the browser a session id; the key lives only in memory, so
// a restart locks everything again.
//
// The file lives in user/dev, outside user/settings, so settings backups don't carry it.

interface Sealed {
  iv: string;
  tag: string;
  data: string;
}

interface DevFile {
  enabled: boolean;
  clientId: string;
  salt: string | null;
  /** A known string sealed with the passphrase key, to check a passphrase against. */
  check: Sealed | null;
  token: Sealed | null;
  login: string | null;
}

export interface DevAuth {
  token: string;
  login: string;
}

/**
 * What is sealed in the file. With "Expire user access tokens" on for the OAuth app, GitHub
 * sends tokens that last about 8 hours plus a refresh token; without it, just a long-lived one.
 */
interface StoredToken {
  access: string;
  refresh?: string;
  /** Epoch ms. Absent for a token that doesn't expire. */
  expiresAt?: number;
  refreshExpiresAt?: number;
}

/** Renew this long before the token runs out, so a release never starts on a dying token. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface DevStatus {
  enabled: boolean;
  hasPassphrase: boolean;
  unlocked: boolean;
  login: string | null;
  clientId: string;
}

const filePath = path.join(userDir, 'dev', 'github.json');
const CHECK = 'spooder-dev';
const SESSION_MS = 8 * 60 * 60 * 1000;
const MIN_PASSPHRASE = 8;

const EMPTY: DevFile = { enabled: false, clientId: '', salt: null, check: null, token: null, login: null };

function read(): DevFile {
  try {
    return { ...EMPTY, ...JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (e) {
    return { ...EMPTY };
  }
}

function write(data: DevFile) {
  fs.ensureDirSync(path.dirname(filePath));
  // 0600 where the drive supports it; the encryption is what protects the token regardless.
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function seal(key: Buffer, text: string): Sealed {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function open(key: Buffer, sealed: Sealed): string | null {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
  } catch (e) {
    return null;
  }
}

const deriveKey = (passphrase: string, salt: string) =>
  crypto.scryptSync(passphrase, Buffer.from(salt, 'base64'), 32);

export default class DevAccountService {
  private static sessions = new Map<string, { key: Buffer; expires: number }>();
  private static failures = 0;
  private static lockedUntil = 0;
  /** One renewal at a time: GitHub kills the old refresh token as it issues the new one. */
  private static refreshing: Promise<StoredToken | null> | null = null;
  private static pending: { deviceCode: string; expires: number; nextPoll: number; interval: number } | null = null;

  static status(sessionId?: string): DevStatus {
    const data = read();
    return {
      enabled: data.enabled,
      hasPassphrase: data.check != null,
      unlocked: DevAccountService.sessionKey(sessionId) != null,
      login: data.token ? data.login : null,
      clientId: data.clientId,
    };
  }

  static isEnabled() {
    return read().enabled;
  }

  /** The session's key, or null if it isn't an unlocked session. Sliding expiry. */
  private static sessionKey(sessionId?: string): Buffer | null {
    const session = sessionId ? DevAccountService.sessions.get(sessionId) : undefined;
    if (!session) return null;
    if (session.expires < Date.now()) {
      DevAccountService.sessions.delete(sessionId as string);
      return null;
    }
    session.expires = Date.now() + SESSION_MS;
    return session.key;
  }

  static requireKey(sessionId?: string): Buffer {
    const key = DevAccountService.sessionKey(sessionId);
    if (!key) throw new Error('Developer tools are locked. Enter the passphrase.');
    return key;
  }

  /**
   * The signed-in GitHub account, or null when nobody has signed in yet. Renews an expiring
   * token first. If GitHub refuses the renewal, the sign-in is dropped and this throws.
   */
  static async auth(sessionId?: string): Promise<DevAuth | null> {
    const key = DevAccountService.requireKey(sessionId);
    const data = read();
    if (!data.token || !data.login) return null;
    let stored = DevAccountService.unseal(key, data.token);
    if (!stored) return null;

    if (stored.refresh && stored.expiresAt && stored.expiresAt - REFRESH_MARGIN_MS < Date.now()) {
      DevAccountService.refreshing ??= DevAccountService.renew(key, stored, data.clientId).finally(() => {
        DevAccountService.refreshing = null;
      });
      stored = await DevAccountService.refreshing;
      if (!stored) {
        throw new Error('The GitHub sign-in expired. Sign in again under Config > Developer Options.');
      }
    }
    return { token: stored.access, login: data.login };
  }

  /** Older files sealed the bare token; newer ones seal a StoredToken. */
  private static unseal(key: Buffer, sealed: Sealed): StoredToken | null {
    const text = open(key, sealed);
    if (!text) return null;
    return text.startsWith('{') ? (JSON.parse(text) as StoredToken) : { access: text };
  }

  private static toStored(result: GitHub.TokenResponse): StoredToken {
    const now = Date.now();
    return {
      access: result.access_token as string,
      refresh: result.refresh_token,
      expiresAt: result.expires_in ? now + result.expires_in * 1000 : undefined,
      refreshExpiresAt: result.refresh_token_expires_in ? now + result.refresh_token_expires_in * 1000 : undefined,
    };
  }

  private static async renew(key: Buffer, stored: StoredToken, clientId: string): Promise<StoredToken | null> {
    // If GitHub can't be reached this throws and the sign-in is kept for the next try.
    const result = await GitHub.refreshAccessToken(clientId, stored.refresh as string);
    if (!result.access_token) {
      // bad_refresh_token: unused for six months, or already replaced. Only signing in again helps.
      write({ ...read(), token: null, login: null });
      return null;
    }
    const renewed = DevAccountService.toStored(result);
    write({ ...read(), token: seal(key, JSON.stringify(renewed)) });
    return renewed;
  }

  private static newSession(key: Buffer) {
    const id = crypto.randomBytes(32).toString('hex');
    DevAccountService.sessions.set(id, { key, expires: Date.now() + SESSION_MS });
    return id;
  }

  private static checkPassphrase(data: DevFile, passphrase: string): Buffer {
    if (Date.now() < DevAccountService.lockedUntil) {
      throw new Error('Too many wrong passphrases. Wait a minute and try again.');
    }
    const key = deriveKey(passphrase, data.salt as string);
    if (open(key, data.check as Sealed) !== CHECK) {
      if (++DevAccountService.failures >= 5) {
        DevAccountService.failures = 0;
        DevAccountService.lockedUntil = Date.now() + 60000;
      }
      throw new Error('Wrong passphrase.');
    }
    DevAccountService.failures = 0;
    return key;
  }

  static unlock(passphrase: string): string {
    const data = read();
    if (!data.check) throw new Error('Developer tools have not been set up yet.');
    return DevAccountService.newSession(DevAccountService.checkPassphrase(data, passphrase));
  }

  /** Turns the tools on. The first time, the passphrase given becomes the passphrase. */
  static enable(passphrase: string): string {
    const data = read();
    let key: Buffer;
    if (data.check) {
      key = DevAccountService.checkPassphrase(data, passphrase);
    } else {
      if (passphrase.length < MIN_PASSPHRASE) {
        throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
      }
      data.salt = crypto.randomBytes(16).toString('base64');
      key = deriveKey(passphrase, data.salt);
      data.check = seal(key, CHECK);
    }
    data.enabled = true;
    write(data);
    return DevAccountService.newSession(key);
  }

  static lock(sessionId?: string) {
    if (sessionId) DevAccountService.sessions.delete(sessionId);
  }

  static disable(sessionId?: string) {
    DevAccountService.requireKey(sessionId);
    write({ ...read(), enabled: false });
    DevAccountService.sessions.clear();
  }

  /** For a forgotten passphrase: forgets it and the GitHub sign-in, and turns the tools off. */
  static reset() {
    const { clientId } = read();
    write({ ...EMPTY, clientId });
    DevAccountService.sessions.clear();
    DevAccountService.pending = null;
  }

  static setClientId(sessionId: string | undefined, clientId: string) {
    DevAccountService.requireKey(sessionId);
    const value = clientId.trim();
    if (value && !/^[A-Za-z0-9.]+$/.test(value)) throw new Error("That doesn't look like a client ID.");
    write({ ...read(), clientId: value });
  }

  // ------------------------------------------------------------------ GitHub sign-in

  static async startSignIn(sessionId?: string) {
    DevAccountService.requireKey(sessionId);
    const { clientId } = read();
    if (!clientId) throw new Error('Enter the OAuth client ID first.');
    const code = await GitHub.startDeviceCode(clientId);
    if (code.error || !code.device_code) {
      throw new Error(
        code.error === 'device_flow_disabled'
          ? 'Device Flow is turned off for this OAuth app. Enable it in the app’s settings on GitHub.'
          : `GitHub: ${code.error_description ?? code.error}`,
      );
    }
    DevAccountService.pending = {
      deviceCode: code.device_code,
      expires: Date.now() + code.expires_in * 1000,
      interval: code.interval,
      nextPoll: Date.now() + code.interval * 1000,
    };
    return {
      userCode: code.user_code,
      verificationUri: code.verification_uri,
      interval: code.interval,
      expiresIn: code.expires_in,
    };
  }

  /** Asks GitHub whether the code has been approved yet. */
  static async pollSignIn(sessionId?: string): Promise<{ pending: boolean; login?: string }> {
    const key = DevAccountService.requireKey(sessionId);
    const pending = DevAccountService.pending;
    if (!pending || pending.expires < Date.now()) {
      DevAccountService.pending = null;
      throw new Error('The sign-in code expired. Start again.');
    }
    // GitHub rejects polls that come faster than the interval it asked for.
    if (Date.now() < pending.nextPoll) return { pending: true };
    pending.nextPoll = Date.now() + pending.interval * 1000;

    const result = await GitHub.pollDeviceCode(read().clientId, pending.deviceCode);
    if (result.access_token) {
      const user = await GitHub.getUser(result.access_token);
      write({ ...read(), token: seal(key, JSON.stringify(DevAccountService.toStored(result))), login: user.login });
      DevAccountService.pending = null;
      return { pending: false, login: user.login };
    }
    if (result.error === 'authorization_pending') return { pending: true };
    if (result.error === 'slow_down') {
      pending.interval = result.interval ?? pending.interval + 5;
      pending.nextPoll = Date.now() + pending.interval * 1000;
      return { pending: true };
    }
    DevAccountService.pending = null;
    throw new Error(
      result.error === 'access_denied'
        ? 'Sign-in was cancelled on GitHub.'
        : `GitHub: ${result.error_description ?? result.error}`,
    );
  }

  static signOut(sessionId?: string) {
    DevAccountService.requireKey(sessionId);
    // Forgets the token here. Revoking it is done on GitHub, under Settings > Applications.
    write({ ...read(), token: null, login: null });
  }
}
