import { Request, Response, Router } from 'express';
import { webLog } from '../Logging';
import DevAccountService from '../service/DevAccountService';
import ReleaseService, { ReleaseKind, VersionBump } from '../service/ReleaseService';

const KINDS: ReleaseKind[] = ['plugin', 'module', 'module-ui'];
const BUMPS: VersionBump[] = ['none', 'patch', 'minor', 'major'];

/** The browser's unlocked session, from DevAccountService.unlock/enable. */
const SESSION_HEADER = 'x-dev-session';

/**
 * Developer tools: Developer Options (passphrase and GitHub sign-in), releasing plugins and
 * modules, and turning a plugin into a repo. Local router only - these push code to the
 * owner's GitHub account, so there is deliberately no public counterpart. Everything that acts
 * also needs the tools switched on and an unlocked session.
 */
export function DevRoutes() {
  const router = Router();

  const fail = (res: Response, e: any, status = 400) => {
    webLog('Dev tools:', e?.message ?? e);
    res.status(status).send({ status: 'error', message: e?.message ?? String(e), log: e?.log ?? [] });
  };

  const sessionOf = (req: Request) => {
    const value = req.headers[SESSION_HEADER];
    return typeof value === 'string' ? value : undefined;
  };

  /** Wraps a handler so a thrown error becomes a JSON reply. Its return value is the response. */
  const handle = (fn: (req: Request) => unknown) => async (req: Request, res: Response) => {
    try {
      res.send((await fn(req)) ?? { status: 'ok' });
    } catch (e) {
      fail(res, e);
    }
  };

  /** For the release routes: tools on, and the signed-in account (null before sign-in). */
  const account = async (req: Request) => {
    if (!DevAccountService.isEnabled()) {
      throw new Error('Developer tools are turned off. Turn them on under Config > Developer Options.');
    }
    return DevAccountService.auth(sessionOf(req));
  };

  const readKind = (value: unknown): ReleaseKind => {
    const kind = String(value) as ReleaseKind;
    if (!KINDS.includes(kind)) throw new Error(`Unknown kind '${value}'.`);
    return kind;
  };

  // ---------------------------------------------------------------- developer options

  router.get('/status', handle((req) => DevAccountService.status(sessionOf(req))));
  router.post('/enable', handle((req) => ({ session: DevAccountService.enable(String(req.body?.passphrase ?? '')) })));
  router.post('/unlock', handle((req) => ({ session: DevAccountService.unlock(String(req.body?.passphrase ?? '')) })));
  router.post('/lock', handle((req) => DevAccountService.lock(sessionOf(req))));
  router.post('/disable', handle((req) => DevAccountService.disable(sessionOf(req))));
  router.post('/reset', handle(() => DevAccountService.reset()));
  router.post(
    '/client_id',
    handle((req) => DevAccountService.setClientId(sessionOf(req), String(req.body?.clientId ?? ''))),
  );
  router.post('/auth/start', handle((req) => DevAccountService.startSignIn(sessionOf(req))));
  router.post('/auth/poll', handle((req) => DevAccountService.pollSignIn(sessionOf(req))));
  router.post('/auth/signout', handle((req) => DevAccountService.signOut(sessionOf(req))));

  // ---------------------------------------------------------------- releases

  // Which module repos exist: only says where Release buttons belong, so no session needed.
  router.get(
    '/targets',
    handle(() => ({ modules: DevAccountService.isEnabled() ? ReleaseService.listModuleTargets() : [] })),
  );

  router.get(
    '/release/status',
    handle(async (req) => {
      const auth = await account(req);
      return ReleaseService.getStatus(readKind(req.query.kind), String(req.query.name), auth);
    }),
  );

  router.post(
    '/release/publish',
    handle(async (req) => {
      const auth = await account(req);
      const bump = (req.body?.bump ?? 'patch') as VersionBump;
      if (!BUMPS.includes(bump)) throw new Error(`Unknown version bump '${bump}'.`);
      const result = await ReleaseService.publish(
        readKind(req.body?.kind),
        String(req.body?.name),
        {
          bump,
          version: req.body?.version ? String(req.body.version) : undefined,
          message: req.body?.message ? String(req.body.message) : undefined,
          notes: req.body?.notes ? String(req.body.notes) : undefined,
          syncWeb: req.body?.syncWeb !== false,
        },
        auth,
      );
      return { status: 'ok', ...result };
    }),
  );

  router.post(
    '/release/create_missing',
    handle(async (req) => {
      const auth = await account(req);
      const result = await ReleaseService.createMissingRelease(
        readKind(req.body?.kind),
        String(req.body?.name),
        auth,
        req.body?.notes,
      );
      return { status: 'ok', ...result };
    }),
  );

  router.get(
    '/repo/preview',
    handle(async (req) => ReleaseService.previewCreateRepo(String(req.query.name), await account(req))),
  );

  router.post(
    '/repo/create',
    handle(async (req) => {
      const auth = await account(req);
      const result = await ReleaseService.createRepo(
        String(req.body?.name),
        {
          repoName: String(req.body?.repoName ?? ''),
          visibility: req.body?.visibility,
          description: req.body?.description ? String(req.body.description) : undefined,
        },
        auth,
      );
      return { status: 'ok', ...result };
    }),
  );

  return { local: router };
}
