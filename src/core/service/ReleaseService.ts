import childProcess from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import { userDir } from '../../Types';
import { spooderLog } from '../Logging';
import {
  PLUGIN_GITATTRIBUTES,
  PLUGIN_GITIGNORE,
  RELEASE_WORKFLOW,
  RELEASE_WORKFLOW_PATH,
} from '../util/ReleaseTemplates';
import * as GitHub from '../util/GitHubApi';
import { compareVersions } from '../util/VersionUtil';
import type { DevAuth } from './DevAccountService';

// Release tooling for the things Spooder's own author develops in place: plugins under
// user/plugins (each its own repo), module backends under src/integration and module web UIs
// under webui/main/src/src/modules/installed (both git submodules).
//
// A release is: bump package.json's version, commit, tag vX.Y.Z, push the branch and tag, and
// - for repos whose workflow builds on "release created" - create the GitHub Release. Repos
// whose workflow builds on a tag push (the modules) create their own release in CI, so for
// those the push is the whole job.
//
// Git work uses the system git. GitHub itself is reached through its API, with the token from
// the sign-in under Developer Options (see DevAccountService); the same token is handed to git
// for fetch and push. Never force-pushes, never moves or deletes a tag that has left this
// machine.
//
// These run only on the local router, behind the developer tools passphrase.

export type ReleaseKind = 'plugin' | 'module' | 'module-ui';
export type VersionBump = 'none' | 'patch' | 'minor' | 'major';
/** 'release': CI builds when a GitHub Release is created. 'tag': CI builds (and releases) on tag push. */
export type PublishMode = 'release' | 'tag';

interface Target {
  kind: ReleaseKind;
  name: string;
  /** The Git working tree: where commits, tags and pushes happen. */
  dir: string;
  /** Where package.json lives - the repo root, or plugin/ in a wrapped plugin repo. */
  pkgDir: string;
  /**
   * True when a plugin's repo is a separate clone (e.g. projects/Spooder-MediaPlayer) rather
   * than the installed folder itself. Spooder then runs a copy installed from a release, and
   * the clone is the newer one - so nothing is copied into it from the installed pages.
   */
  linked: boolean;
  /** Plugins only: the installed folder under user/plugins. */
  installDir: string | null;
}

export interface FileChange {
  status: string;
  path: string;
}

export interface WebSyncFolder {
  /** Folder inside the repo, e.g. 'overlay', or 'icon.png'. */
  folder: string;
  /** Where Spooder serves it from, relative to the user folder. */
  source: string;
  added: string[];
  changed: string[];
  removed: string[];
}

export interface ReleaseStatus {
  kind: ReleaseKind;
  name: string;
  isRepo: boolean;
  remoteUrl: string | null;
  github: { owner: string; repo: string } | null;
  /** The working tree releases are made from. */
  repoPath: string | null;
  linked: boolean;
  /** Plugins only: the version Spooder has installed, which a linked clone may be ahead of. */
  installedVersion: string | null;
  branch: string | null;
  /** The remote branch a push goes to, e.g. 'origin/0.6-dev'. */
  pushTarget: string | null;
  ahead: number;
  behind: number;
  fetchError: string | null;
  version: string | null;
  lastTag: string | null;
  commits: { hash: string; subject: string }[];
  files: FileChange[];
  /** True when this check turned off core.fileMode because only permission bits differed. */
  fixedFileMode: boolean;
  publishMode: PublishMode;
  workflow: string | null;
  /** A tag that was pushed but whose GitHub Release was never created (release mode only). */
  missingRelease: string | null;
  webSync: WebSyncFolder[];
  /** The signed-in GitHub login, or null. */
  account: string | null;
  /** Reasons a release can't be made right now. Empty when it can. */
  problems: string[];
}

export interface PublishOptions {
  bump: VersionBump;
  /** Explicit version; overrides bump when set. */
  version?: string;
  message?: string;
  notes?: string;
  syncWeb?: boolean;
}

export interface PublishResult {
  version: string;
  tag: string;
  releaseUrl: string | null;
  actionsUrl: string | null;
  log: string[];
}

export interface CreateRepoOptions {
  repoName: string;
  visibility: 'public' | 'private';
  description?: string;
}

const NAME = /^[A-Za-z0-9._-]+$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const WEB_FOLDERS = ['overlay', 'utility', 'settings', 'public'];

function projectRoot(): string {
  return path.resolve(__dirname, '../../..');
}

// execFile, never a shell, so names and messages can't be read as shell syntax. Prompts are
// off: this runs headless, so missing credentials must fail fast rather than hang.
function run(cmd: string, args: string[], cwd: string, timeout: number, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      cmd,
      args,
      { cwd, timeout, maxBuffer: 1024 * 1024 * 16, env },
      (error: any, stdout: string, stderr: string) => {
        if (error) {
          reject(new Error((stderr || error.message || `${cmd} failed`).trim()));
          return;
        }
        // trimEnd, not trim: porcelain status lines start with a meaningful space.
        resolve(stdout.trimEnd());
      },
    );
  });
}

/**
 * Environment that signs git in to github.com with the developer's token. Passed as config
 * through the environment (git 2.31+), so the token is neither on the command line nor written
 * into .git/config, and other credential helpers are switched off for the call.
 */
function gitEnv(auth?: DevAuth | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (auth) {
    const basic = Buffer.from(`x-access-token:${auth.token}`).toString('base64');
    Object.assign(env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${basic}`,
    });
  }
  return env;
}

const git = (args: string[], cwd: string, timeout = 120000, auth?: DevAuth | null) =>
  run('git', args, cwd, timeout, gitEnv(auth));

/** A machine that has never committed has no git identity; use the GitHub account's. */
async function ensureIdentity(dir: string, auth: DevAuth) {
  if (!(await git(['config', 'user.name'], dir).catch(() => ''))) {
    await git(['config', 'user.name', auth.login], dir);
  }
  if (!(await git(['config', 'user.email'], dir).catch(() => ''))) {
    await git(['config', 'user.email', `${auth.login}@users.noreply.github.com`], dir);
  }
}

const SIGN_IN = 'Sign in to GitHub under Config > Developer Options.';

function parseGitHub(url: string | null): { owner: string; repo: string } | null {
  if (!url) return null;
  const match =
    url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i) ??
    url.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
  return match ? { owner: match[1], repo: match[2] } : null;
}

function bumpVersion(version: string, bump: VersionBump): string {
  const [major, minor, patch] = version
    .replace(/^v/, '')
    .split(/[.-]/)
    .map((p) => parseInt(p, 10) || 0);
  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    default:
      return `${major}.${minor}.${patch}`;
  }
}

/** Every file under dir, relative and with forward slashes. Skips .git and node_modules. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, rel: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), relPath);
      else if (entry.isFile()) out.push(relPath);
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

/**
 * Same content, ignoring CRLF vs LF in text files: the repo normalizes line endings anyway
 * (.gitattributes text=auto), so a copy that differs only there is not a change.
 */
function sameFile(a: string, b: string): boolean {
  const bufA = fs.readFileSync(a);
  const bufB = fs.readFileSync(b);
  if (bufA.equals(bufB)) return true;
  const isText = (buf: Buffer) => !buf.subarray(0, 8000).includes(0);
  if (!isText(bufA) || !isText(bufB)) return false;
  const lf = (buf: Buffer) => buf.toString('utf8').replace(/\r\n/g, '\n');
  return lf(bufA) === lf(bufB);
}

export default class ReleaseService {
  /** One operation per repo at a time, so a double click can't tag twice. */
  private static busy = new Set<string>();

  // ------------------------------------------------------------------ targets

  static resolveTarget(kind: ReleaseKind, name: string): Target {
    if (!NAME.test(name ?? '')) {
      throw new Error(`'${name}' is not a valid name.`);
    }
    if (kind === 'plugin') {
      const installDir = path.join(userDir, 'plugins', name);
      if (!fs.existsSync(path.join(installDir, 'package.json'))) {
        throw new Error(`No plugin named '${name}' is installed.`);
      }
      if (fs.existsSync(path.join(installDir, '.git'))) {
        return { kind, name, dir: installDir, pkgDir: installDir, linked: false, installDir };
      }
      const linked = ReleaseService.findLinkedRepo(name);
      if (linked) {
        return { kind, name, dir: linked.dir, pkgDir: linked.pkgDir, linked: true, installDir };
      }
      // Not a repo anywhere yet: Create repo works on the installed folder.
      return { kind, name, dir: installDir, pkgDir: installDir, linked: false, installDir };
    }

    let dir: string;
    if (kind === 'module') dir = path.join(projectRoot(), 'src', 'integration', name);
    else if (kind === 'module-ui')
      dir = path.join(projectRoot(), 'webui', 'main', 'src', 'src', 'modules', 'installed', name);
    else throw new Error(`Unknown release target kind '${kind}'.`);

    if (!fs.existsSync(path.join(dir, 'package.json'))) {
      throw new Error(`No ${kind} named '${name}' was found.`);
    }
    return { kind, name, dir, pkgDir: dir, linked: false, installDir: null };
  }

  /** The plugin's separate clone next to Spooder, if it's developed in one. */
  static getLinkedRepoDir(name: string): string | null {
    if (!NAME.test(name)) return null;
    // A plugin that is itself a repo has no separate clone.
    if (fs.existsSync(path.join(userDir, 'plugins', name, '.git'))) return null;
    return ReleaseService.findLinkedRepo(name)?.dir ?? null;
  }

  /**
   * A plugin developed in its own clone next to Spooder (projects/Spooder-MediaPlayer beside
   * projects/Spooder-Dev) and installed into Spooder from its releases. Found by the plugin
   * name in the clone's package.json - at the root for flat repos, or under plugin/ or the
   * pre-0.5 command/ for wrapped ones. One folder deep only, so this stays a quick scan.
   */
  private static findLinkedRepo(name: string): { dir: string; pkgDir: string } | null {
    const parent = path.dirname(projectRoot());
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch (e) {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(parent, entry.name);
      if (dir === projectRoot() || !fs.existsSync(path.join(dir, '.git'))) continue;
      for (const sub of ['', 'plugin', 'command']) {
        const pkgDir = path.join(dir, sub);
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
          // display_name marks a Spooder plugin, so an unrelated package that happens to
          // share the name isn't picked up.
          if (pkg.name === name && pkg.display_name) return { dir, pkgDir };
        } catch (e) {
          // No package.json here.
        }
      }
    }
    return null;
  }

  /** The module backends and module UIs on disk that are git checkouts. */
  static listModuleTargets(): { kind: ReleaseKind; name: string; version: string | null }[] {
    const roots: [ReleaseKind, string][] = [
      ['module', path.join(projectRoot(), 'src', 'integration')],
      ['module-ui', path.join(projectRoot(), 'webui', 'main', 'src', 'src', 'modules', 'installed')],
    ];
    const out: { kind: ReleaseKind; name: string; version: string | null }[] = [];
    for (const [kind, root] of roots) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const dir = path.join(root, entry.name);
        if (!entry.isDirectory() || !fs.existsSync(path.join(dir, '.git'))) continue;
        out.push({ kind, name: entry.name, version: ReleaseService.readVersion(dir) });
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ status

  static async getStatus(
    kind: ReleaseKind,
    name: string,
    auth: DevAuth | null,
    fetch = true,
  ): Promise<ReleaseStatus> {
    const target = ReleaseService.resolveTarget(kind, name);
    const { dir } = target;
    const isRepo = fs.existsSync(path.join(dir, '.git'));

    const status: ReleaseStatus = {
      kind,
      name,
      isRepo,
      repoPath: isRepo ? path.resolve(dir) : null,
      linked: target.linked,
      installedVersion: target.installDir ? ReleaseService.readVersion(target.installDir) : null,
      remoteUrl: null,
      github: null,
      branch: null,
      pushTarget: null,
      ahead: 0,
      behind: 0,
      fetchError: null,
      version: ReleaseService.readVersion(target.pkgDir),
      lastTag: null,
      commits: [],
      files: [],
      fixedFileMode: false,
      publishMode: 'release',
      workflow: null,
      missingRelease: null,
      webSync: kind === 'plugin' && !target.linked ? ReleaseService.diffWebFolders(target) : [],
      account: auth?.login ?? null,
      problems: [],
    };

    if (!status.isRepo) {
      status.problems.push('This is not a Git repo yet.');
      return status;
    }

    // The configured URL as written, not rewritten by url.*.insteadOf.
    status.remoteUrl = (await git(['config', '--get', 'remote.origin.url'], dir).catch(() => '')) || null;
    status.github = parseGitHub(status.remoteUrl);
    status.branch = (await git(['branch', '--show-current'], dir).catch(() => '')) || null;

    if (fetch && status.remoteUrl) {
      await git(['fetch', '--tags', 'origin'], dir, 60000, auth).catch((e) => {
        status.fetchError = e.message;
      });
    }

    if (status.branch) {
      const upstream = await git(['rev-parse', '--abbrev-ref', '@{u}'], dir).catch(() => null);
      status.pushTarget = upstream ?? `origin/${status.branch}`;
      if (upstream) {
        const counts = await git(['rev-list', '--left-right', '--count', `HEAD...${upstream}`], dir).catch(
          () => '0\t0',
        );
        const [ahead, behind] = counts.split(/\s+/).map((n) => parseInt(n, 10) || 0);
        status.ahead = ahead;
        status.behind = behind;
      }
    }

    status.fixedFileMode = await ReleaseService.ignoreModeOnlyChanges(dir);
    status.lastTag = await git(['describe', '--tags', '--abbrev=0', '--match', 'v*'], dir).catch(() => null);
    status.commits = await ReleaseService.commitsSince(dir, status.lastTag);
    status.files = await ReleaseService.changedFiles(dir);

    const workflow = ReleaseService.detectWorkflow(dir);
    status.publishMode = workflow.mode;
    status.workflow = workflow.file;

    if (auth && status.github) {
      const { owner, repo } = status.github;
      try {
        const info = await GitHub.getRepo(auth.token, owner, repo);
        if (!info?.permissions?.push) {
          status.problems.push(
            `${auth.login} doesn't have write access to ${owner}/${repo}. Fork it and open a pull request instead.`,
          );
        } else if (
          status.publishMode === 'release' &&
          status.lastTag &&
          !(await GitHub.getReleaseByTag(auth.token, owner, repo, status.lastTag))
        ) {
          status.missingRelease = status.lastTag;
        }
      } catch (e: any) {
        status.problems.push(
          e.status === 401 ? `GitHub no longer accepts the sign-in. ${SIGN_IN}` : e.message,
        );
      }
    }

    // What would stop a release.
    if (!status.remoteUrl) status.problems.push('The repo has no "origin" remote.');
    else if (!status.github) status.problems.push('The "origin" remote is not a GitHub repo.');
    if (!status.branch) status.problems.push('HEAD is detached. Check out a branch first.');
    if (status.fetchError) status.problems.push(`Couldn't reach GitHub: ${status.fetchError}`);
    if (status.behind > 0)
      status.problems.push(
        `${status.pushTarget} has ${status.behind} commit${status.behind === 1 ? '' : 's'} this checkout doesn't. Pull first.`,
      );
    if (!status.version) status.problems.push('package.json has no version.');
    if (!auth) status.problems.push(SIGN_IN);

    return status;
  }

  private static readVersion(dir: string): string | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Repos on drives without Unix permissions (NTFS/exFAT mounts) show every file as modified,
   * because every file reads back as mode 777. When the only differences are mode changes,
   * turn core.fileMode off for this repo so they stop appearing - and stop being committed.
   */
  private static async ignoreModeOnlyChanges(dir: string): Promise<boolean> {
    const fileMode = await git(['config', '--get', 'core.fileMode'], dir).catch(() => 'true');
    if (fileMode === 'false') return false;
    const summary = await git(['diff', '--summary'], dir).catch(() => '');
    if (!/mode change/.test(summary)) return false;
    await git(['config', 'core.fileMode', 'false'], dir);
    return true;
  }

  private static async commitsSince(dir: string, tag: string | null) {
    const range = tag ? [`${tag}..HEAD`] : ['-n', '50', 'HEAD'];
    const out = await git(['log', '--pretty=format:%h%x09%s', ...range], dir).catch(() => '');
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, ...subject] = line.split('\t');
        return { hash, subject: subject.join('\t') };
      });
  }

  private static async changedFiles(dir: string): Promise<FileChange[]> {
    const out = await git(['status', '--porcelain=v1', '--untracked-files=all'], dir).catch(() => '');
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => ({ status: line.slice(0, 2).trim() || '?', path: line.slice(3) }));
  }

  /** Reads .github/workflows to tell whether CI builds on "release created" or on a tag push. */
  private static detectWorkflow(dir: string): { mode: PublishMode; file: string | null } {
    const folder = path.join(dir, '.github', 'workflows');
    if (!fs.existsSync(folder)) return { mode: 'release', file: null };
    let tagFile: string | null = null;
    for (const file of fs.readdirSync(folder).filter((f) => /\.ya?ml$/.test(f))) {
      const text = fs.readFileSync(path.join(folder, file), 'utf8');
      if (/^\s*release:\s*$/m.test(text) && /types:.*created/.test(text)) {
        return { mode: 'release', file };
      }
      if (/^\s*tags:/m.test(text) && /(gh release create|action-gh-release)/.test(text)) {
        tagFile = file;
      }
    }
    return tagFile ? { mode: 'tag', file: tagFile } : { mode: 'release', file: null };
  }

  // ------------------------------------------------------------------ web folder sync

  /**
   * A plugin's pages are served from user/web/<folder>/<name>, but its repo keeps them in
   * <plugin>/<folder>. Pages are edited where Spooder serves them, so before a release the
   * served copy is copied into the repo. This reports what that copy would change.
   */
  static diffWebFolders(target: Target): WebSyncFolder[] {
    const result: WebSyncFolder[] = [];
    for (const folder of WEB_FOLDERS) {
      const source = path.join(userDir, 'web', folder, target.name);
      if (!fs.existsSync(source)) continue;
      const dest = path.join(target.dir, folder);
      const sourceFiles = listFiles(source);
      const destFiles = new Set(listFiles(dest));
      const entry: WebSyncFolder = {
        folder,
        source: `web/${folder}/${target.name}`,
        added: [],
        changed: [],
        removed: [],
      };
      for (const file of sourceFiles) {
        if (!destFiles.has(file)) entry.added.push(file);
        else if (!sameFile(path.join(source, file), path.join(dest, file))) entry.changed.push(file);
        destFiles.delete(file);
      }
      entry.removed = [...destFiles];
      if (entry.added.length || entry.changed.length || entry.removed.length) result.push(entry);
    }

    const icon = path.join(userDir, 'web', 'icons', `${target.name}.png`);
    const repoIcon = path.join(target.dir, 'icon.png');
    if (fs.existsSync(icon)) {
      if (!fs.existsSync(repoIcon)) {
        result.push({ folder: 'icon.png', source: `web/icons/${target.name}.png`, added: ['icon.png'], changed: [], removed: [] });
      } else if (!sameFile(icon, repoIcon)) {
        result.push({ folder: 'icon.png', source: `web/icons/${target.name}.png`, added: [], changed: ['icon.png'], removed: [] });
      }
    }
    return result;
  }

  private static applyWebSync(target: Target, log: string[]) {
    for (const entry of ReleaseService.diffWebFolders(target)) {
      if (entry.folder === 'icon.png') {
        fs.copyFileSync(path.join(userDir, entry.source), path.join(target.dir, 'icon.png'));
        log.push('Copied the plugin icon into the repo.');
        continue;
      }
      const source = path.join(userDir, entry.source);
      const dest = path.join(target.dir, entry.folder);
      for (const file of [...entry.added, ...entry.changed]) {
        fs.ensureDirSync(path.dirname(path.join(dest, file)));
        fs.copyFileSync(path.join(source, file), path.join(dest, file));
      }
      for (const file of entry.removed) {
        fs.removeSync(path.join(dest, file));
      }
      log.push(
        `Copied ${entry.source} into ${entry.folder}/ (${entry.added.length} added, ` +
          `${entry.changed.length} changed, ${entry.removed.length} removed).`,
      );
    }
  }

  // ------------------------------------------------------------------ release

  static async publish(
    kind: ReleaseKind,
    name: string,
    options: PublishOptions,
    auth: DevAuth | null,
  ): Promise<PublishResult> {
    const key = `${kind}:${name}`;
    if (ReleaseService.busy.has(key)) throw new Error('A release for this is already running.');
    ReleaseService.busy.add(key);
    try {
      if (!auth) throw new Error(SIGN_IN);
      return await ReleaseService.doPublish(kind, name, options, auth);
    } finally {
      ReleaseService.busy.delete(key);
    }
  }

  private static async doPublish(
    kind: ReleaseKind,
    name: string,
    options: PublishOptions,
    auth: DevAuth,
  ): Promise<PublishResult> {
    const target = ReleaseService.resolveTarget(kind, name);
    const { dir } = target;
    const log: string[] = [];
    const status = await ReleaseService.getStatus(kind, name, auth);
    if (status.problems.length) throw new Error(status.problems.join(' '));

    const current = status.version as string;
    const version = options.version?.trim() || bumpVersion(current, options.bump ?? 'patch');
    if (!VERSION.test(version)) throw new Error(`'${version}' is not a version like 1.2.3.`);
    if (status.lastTag && compareVersions(version, status.lastTag) <= 0) {
      throw new Error(`${version} is not newer than the last release, ${status.lastTag}.`);
    }
    const tag = `v${version}`;
    if (await git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], dir).then(() => true, () => false)) {
      throw new Error(`Tag ${tag} already exists in this checkout.`);
    }
    if (await git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], dir, 60000, auth)) {
      throw new Error(`Tag ${tag} already exists on GitHub.`);
    }

    if (kind === 'plugin' && !target.linked && options.syncWeb !== false) {
      ReleaseService.applyWebSync(target, log);
    }
    if (version !== current) {
      ReleaseService.writeVersion(target.pkgDir, version);
      log.push(`Set version ${current} -> ${version}.`);
    }

    await ensureIdentity(dir, auth);
    await git(['add', '-A'], dir);
    const hasStaged = await git(['diff', '--cached', '--quiet'], dir).then(() => false, () => true);
    if (hasStaged) {
      const message = options.message?.trim() || `Release ${tag}`;
      await git(['commit', '-m', message], dir);
      log.push(`Committed: ${message.split('\n')[0]}`);
    }

    await git(['tag', '-a', tag, '-m', tag], dir);
    log.push(`Tagged ${tag}.`);

    // Branch and tag go up together, or neither does.
    const branch = status.branch as string;
    const remoteBranch = (status.pushTarget ?? `origin/${branch}`).replace(/^origin\//, '');
    try {
      await git(
        ['push', '--atomic', 'origin', `HEAD:refs/heads/${remoteBranch}`, `refs/tags/${tag}`],
        dir,
        180000,
        auth,
      );
    } catch (e: any) {
      // The tag never left this machine, so it's safe to remove and the release can be retried.
      // The commit stays; a retry with "keep version" picks it up.
      await git(['tag', '-d', tag], dir).catch(() => undefined);
      throw new Error(`Push failed, nothing was published. The commit is kept locally. ${e.message}`);
    }
    log.push(`Pushed ${branch} to origin/${remoteBranch} with ${tag}.`);

    const github = status.github as { owner: string; repo: string };
    const actionsUrl = `https://github.com/${github.owner}/${github.repo}/actions`;
    let releaseUrl: string | null = null;

    if (status.publishMode === 'release') {
      const notes = options.notes?.trim() || ReleaseService.defaultNotes(status.commits, options.message);
      try {
        releaseUrl = (await GitHub.createRelease(auth.token, github.owner, github.repo, tag, notes)).html_url;
        log.push(`Created the GitHub Release. ${status.workflow ? 'Its workflow builds the zip now.' : ''}`.trim());
      } catch (e: any) {
        log.push(`Tag pushed, but the GitHub Release could not be created: ${e.message}`);
        throw Object.assign(new Error(log[log.length - 1]), { log, partial: true });
      }
    } else {
      releaseUrl = `https://github.com/${github.owner}/${github.repo}/releases/tag/${tag}`;
      log.push(`${status.workflow ?? 'The workflow'} builds and publishes the release from the tag.`);
    }

    spooderLog(`Released ${kind} ${name} ${tag}`);
    return { version, tag, releaseUrl, actionsUrl, log };
  }

  /** For a tag that went up but whose release creation failed. */
  static async createMissingRelease(
    kind: ReleaseKind,
    name: string,
    auth: DevAuth | null,
    notes?: string,
  ): Promise<PublishResult> {
    if (!auth) throw new Error(SIGN_IN);
    const status = await ReleaseService.getStatus(kind, name, auth);
    if (!status.missingRelease || !status.github) {
      throw new Error('There is no tag waiting for a release.');
    }
    const tag = status.missingRelease;
    const { owner, repo } = status.github;
    const { dir } = ReleaseService.resolveTarget(kind, name);
    // Creating a release for a tag GitHub doesn't have would make one on the default branch.
    if (!(await git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], dir, 60000, auth))) {
      throw new Error(`${tag} was never pushed to GitHub. Push it first.`);
    }
    const commits = await ReleaseService.commitsBetweenTags(dir, tag);
    const release = await GitHub.createRelease(
      auth.token,
      owner,
      repo,
      tag,
      notes?.trim() || ReleaseService.defaultNotes(commits),
    );
    return {
      version: tag.replace(/^v/, ''),
      tag,
      releaseUrl: release.html_url,
      actionsUrl: `https://github.com/${owner}/${repo}/actions`,
      log: [`Created the GitHub Release for ${tag}.`],
    };
  }

  private static async commitsBetweenTags(dir: string, tag: string) {
    const previous = await git(['describe', '--tags', '--abbrev=0', '--match', 'v*', `${tag}^`], dir).catch(() => null);
    const range = previous ? `${previous}..${tag}` : tag;
    const out = await git(['log', '--pretty=format:%h%x09%s', range], dir).catch(() => '');
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, ...subject] = line.split('\t');
        return { hash, subject: subject.join('\t') };
      });
  }

  private static defaultNotes(commits: { hash: string; subject: string }[], message?: string): string {
    const lines = commits.map((c) => `- ${c.subject}`);
    const first = message?.trim().split('\n')[0];
    if (first && !/^Release v/.test(first) && !commits.some((c) => c.subject === first)) lines.unshift(`- ${first}`);
    return lines.length ? `## Changes\n\n${lines.join('\n')}` : 'Maintenance release.';
  }

  /** Sets the version in package.json (keeping its indentation) and package-lock.json. */
  private static writeVersion(dir: string, version: string) {
    const write = (file: string, update: (json: any) => void) => {
      const full = path.join(dir, file);
      if (!fs.existsSync(full)) return;
      const text = fs.readFileSync(full, 'utf8');
      const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? '  ';
      const json = JSON.parse(text);
      update(json);
      fs.writeFileSync(full, JSON.stringify(json, null, indent) + (text.endsWith('\n') ? '\n' : ''));
    };
    write('package.json', (json) => {
      json.version = version;
    });
    write('package-lock.json', (json) => {
      if (json.version !== undefined) json.version = version;
      if (json.packages?.['']) json.packages[''].version = version;
    });
  }

  // ------------------------------------------------------------------ create repo

  /** What Create repo would do for a plugin that isn't a repo yet. */
  static async previewCreateRepo(name: string, auth: DevAuth | null) {
    const target = ReleaseService.resolveTarget('plugin', name);
    const ignored = new Set(['node_modules', 'build', 'dist', 'js', 'settings.json', '_share', 'store', '.git']);
    const entries = fs
      .readdirSync(target.dir, { withFileTypes: true })
      .filter((e) => !ignored.has(e.name) && !e.name.endsWith('.log'))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    const pkg = JSON.parse(fs.readFileSync(path.join(target.dir, 'package.json'), 'utf8'));

    return {
      name,
      isRepo: fs.existsSync(path.join(target.dir, '.git')),
      account: auth?.login ?? null,
      suggestedRepoName: ReleaseService.suggestRepoName(pkg.display_name || name),
      description: pkg.description ?? '',
      version: pkg.version ?? null,
      entries,
      adds: [
        !fs.existsSync(path.join(target.dir, '.gitignore')) ? '.gitignore' : null,
        !fs.existsSync(path.join(target.dir, '.gitattributes')) ? '.gitattributes' : null,
        !fs.existsSync(path.join(target.dir, RELEASE_WORKFLOW_PATH)) ? RELEASE_WORKFLOW_PATH : null,
      ].filter(Boolean),
      webSync: ReleaseService.diffWebFolders(target),
      excluded: ['settings.json', 'store/', '_share/', 'node_modules/', 'build/', 'dist/', 'js/'],
    };
  }

  private static suggestRepoName(displayName: string) {
    const words = displayName.replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    return 'Spooder-' + words.map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  }

  static async createRepo(name: string, options: CreateRepoOptions, auth: DevAuth | null) {
    const key = `plugin:${name}`;
    if (ReleaseService.busy.has(key)) throw new Error('Something is already running for this plugin.');
    ReleaseService.busy.add(key);
    try {
      if (!auth) throw new Error(SIGN_IN);
      return await ReleaseService.doCreateRepo(name, options, auth);
    } finally {
      ReleaseService.busy.delete(key);
    }
  }

  private static async doCreateRepo(name: string, options: CreateRepoOptions, auth: DevAuth) {
    const target = ReleaseService.resolveTarget('plugin', name);
    const { dir } = target;
    const log: string[] = [];
    const repoName = options.repoName?.trim();

    if (target.linked) throw new Error(`${name} already has a repo at ${dir}.`);
    if (fs.existsSync(path.join(dir, '.git'))) throw new Error(`${name} is already a Git repo.`);
    if (!repoName || !NAME.test(repoName)) throw new Error('Repo names can use letters, numbers, ., - and _.');
    if (options.visibility !== 'public' && options.visibility !== 'private') {
      throw new Error('Choose public or private.');
    }
    const fullName = `${auth.login}/${repoName}`;
    if (await GitHub.getRepo(auth.token, auth.login, repoName)) {
      throw new Error(`${fullName} already exists on GitHub.`);
    }

    // Ignore rules go in before anything is staged, so settings.json (which can hold keys)
    // and the plugin's data store can never reach the first commit.
    ReleaseService.ensureGitignore(dir, log);
    if (!fs.existsSync(path.join(dir, '.gitattributes'))) {
      fs.writeFileSync(path.join(dir, '.gitattributes'), PLUGIN_GITATTRIBUTES);
      log.push('Added .gitattributes.');
    }
    if (!fs.existsSync(path.join(dir, RELEASE_WORKFLOW_PATH))) {
      fs.ensureDirSync(path.dirname(path.join(dir, RELEASE_WORKFLOW_PATH)));
      fs.writeFileSync(path.join(dir, RELEASE_WORKFLOW_PATH), RELEASE_WORKFLOW);
      log.push(`Added ${RELEASE_WORKFLOW_PATH}.`);
    }
    ReleaseService.applyWebSync(target, log);

    await git(['init', '-b', 'main'], dir);
    await git(['config', 'core.fileMode', 'false'], dir);
    await ensureIdentity(dir, auth);
    await git(['add', '-A'], dir);
    await git(['commit', '-m', 'Initial commit'], dir);
    log.push('Created the repo and the first commit on main.');

    let url: string;
    try {
      const repo = await GitHub.createUserRepo(
        auth.token,
        repoName,
        options.visibility === 'private',
        options.description?.trim() || undefined,
      );
      url = repo.html_url;
      await git(['remote', 'add', 'origin', repo.clone_url], dir);
      await git(['push', '-u', 'origin', 'main'], dir, 180000, auth);
    } catch (e: any) {
      throw Object.assign(
        new Error(`The local repo was created, but publishing it to GitHub failed: ${e.message}`),
        { log, partial: true },
      );
    }
    log.push(`Published ${options.visibility} repo ${url}.`);
    spooderLog(`Created ${options.visibility} repo ${fullName} for plugin ${name}`);
    return { url, fullName, log };
  }

  private static ensureGitignore(dir: string, log: string[]) {
    const file = path.join(dir, '.gitignore');
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, PLUGIN_GITIGNORE);
      log.push('Added .gitignore.');
      return;
    }
    const text = fs.readFileSync(file, 'utf8');
    const lines = new Set(text.split(/\r?\n/).map((l) => l.trim()));
    const required = ['node_modules/', '/settings.json', '/_share/', '/store/'];
    const missing = required.filter((r) => !lines.has(r) && !lines.has(r.replace(/^\//, '')));
    if (missing.length) {
      fs.appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}\n# Spooder per-install data\n${missing.join('\n')}\n`);
      log.push(`Added ${missing.join(', ')} to .gitignore.`);
    }
  }
}
