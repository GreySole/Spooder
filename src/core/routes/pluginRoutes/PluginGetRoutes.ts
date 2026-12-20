import PluginIconService from '../../service/PluginIconService';
import express, { Request, Response } from 'express';
import fs from 'fs-extra';
import path from 'path';
import { KeyedObject, userDir } from '../../../Types';
import { webLog } from '../../Logging';
import ModuleService from '../../service/ModuleService';
import ConfigService from '../../service/ConfigService';
import OSCService from '../../service/OSCService';
import PluginRepoService from '../../service/PluginRepoService';
import PluginService from '../../service/PluginService';
import ShareService from '../../service/ShareService';
import { isLocal, WebService } from '../../service/WebService';
import { webJoin } from '../../util/PathUtil';

export function registerGetRoutes(router: express.Router, publicRouter: express.Router) {
  async function pluginGet(req: Request, res: Response) {
    const sconfig = ConfigService.getConfig();
    const pluginName = req.query.plugin as string;
    const shareKey = req.query.key as string;
    let pluginSettings = null;

    let shareInfo = null;
    try {
      let settingsPath = path.join(userDir, 'plugins', pluginName, 'settings.json');
      if (shareKey) {
        const share = ShareService.getShareByKey(shareKey);
        const shareSettingsPath = path.join(
          userDir,
          'plugins',
          pluginName,
          '_share',
          `${share?.shareId}.json`,
        );
        if (fs.existsSync(shareSettingsPath)) {
          settingsPath = shareSettingsPath;
        }
        shareInfo = share?.share;
      }
      const thisPlugin = fs.readFileSync(settingsPath, {
        encoding: 'utf8',
      });
      pluginSettings = JSON.parse(thisPlugin);
    } catch (e) {
      webLog(pluginName + ' has no settings');
    }

    let oscInfo = null;

    if (isLocal(req)) {
      oscInfo = {
        host: sconfig.network.host,
        name: pluginName,
        port: sconfig.network.host_port,
        external: false,
        settings: pluginSettings,
        shareInfo,
      };
    } else {
      oscInfo = {
        host: WebService.getPublicHTTPUrl(),
        name: pluginName,
        port: null,
        external: true,
        settings: pluginSettings,
        shareInfo,
      };
    }

    res.send({ express: JSON.stringify(oscInfo) });
  }

  router.get('/get', pluginGet);
  publicRouter.get('/get', pluginGet);

  router.get('/get_list', async (req: Request, res: Response) => {
    const activePlugins = PluginService.getActivePlugins();
    const pluginPacks = {} as KeyedObject;
    for (let a in activePlugins) {
      const thisPlugin = activePlugins[a];

      pluginPacks[a] = {
        name: thisPlugin.name ? thisPlugin.name : a,
        version: thisPlugin.version ? thisPlugin.version : 'Unknown Version',
        author: thisPlugin.author ? thisPlugin.author : 'Unknown Author',
        description: thisPlugin.description ? thisPlugin.description : '',
        dependencies: thisPlugin.dependencies ? thisPlugin.dependencies : {},
        status: thisPlugin.status,
        assetBrowserPath: '/',
        assetPath: webJoin('assets', a),
        hasOverlay: thisPlugin.hasOverlay,
        hasUtility: thisPlugin.hasUtility,
        hasPublic: thisPlugin.hasPublic,
        requiresPublicHosting: thisPlugin.requiresPublicHosting,
        publicAccess: ShareService.isPluginPublic(a),
        publicHostingAvailable: !!WebService.getPublicHTTPUrl(),
        permissions: thisPlugin.permissions,
        pluginMode: thisPlugin.pluginMode,
        devMode: thisPlugin.devMode,
        hasCustomIcon: PluginIconService.hasOverride(a),
        repo: PluginRepoService.getRepoForClient(a),
      };
    }

    res.send(JSON.stringify(pluginPacks));
  });

  // What each streaming service's authorization is still missing, across all modules.
  router.get('/get_missing_permissions', async (req: Request, res: Response) => {
    const modules = ModuleService.getStreamModules();
    const missing = [] as KeyedObject[];
    for (const provider in modules) {
      try {
        const found = (await modules[provider].getMissingPermissions?.()) ?? [];
        missing.push(...found.map((m) => ({ ...m, provider })));
      } catch (e) {
        // One service being unreachable should not hide what the others report.
      }
    }
    res.send({ missing });
  });

  router.get('/get_plugin_repos', async (req: Request, res: Response) => {
    res.send({
      status: 'ok',
      gitAvailable: await PluginRepoService.isGitAvailable(),
      repos: PluginRepoService.getReposForClient(),
    });
  });

  // Without ?pluginname= this checks every tracked plugin, same as the scheduled job.
  router.get('/check_plugin_updates', async (req: Request, res: Response) => {
    const pluginName = req.query.pluginname as string | undefined;
    try {
      if (pluginName) {
        const update = await PluginRepoService.checkForUpdate(pluginName);
        res.send({ status: 'ok', updates: { [pluginName]: update } });
      } else {
        res.send({ status: 'ok', updates: await PluginRepoService.checkAllForUpdates() });
      }
    } catch (e: any) {
      webLog('Plugin update check failed:', e.message ?? e);
      res.status(400).send({ status: 'error', message: e.message ?? 'Update check failed' });
    }
  });

  /**
   * Public-serving state for one plugin: whether it is switched on, whether public hosting is
   * actually up to serve it, and the URLs to open when both are true. The URLs are only
   * returned for the owner's local router - they carry the access key.
   */
  router.get('/get_plugin_public', (req: Request, res: Response) => {
    const pluginName = String(req.query.plugin ?? '');
    const plugin = PluginService.getActivePlugins()[pluginName];
    if (!plugin) {
      res.status(404).send({ status: 'error', message: 'Plugin not found' });
      return;
    }

    const enabled = ShareService.isPluginPublic(pluginName);
    const host = WebService.getPublicHTTPUrl();
    const key = enabled ? ShareService.getPluginShareKey(pluginName) : '';
    const urlFor = (kind: 'overlay' | 'utility') =>
      enabled && host ? webJoin(host, kind, pluginName) + `?key=${key}` : '';

    res.send({
      status: 'ok',
      enabled,
      publicHostingAvailable: !!host,
      overlayUrl: plugin.hasOverlay ? urlFor('overlay') : '',
      utilityUrl: plugin.hasUtility ? urlFor('utility') : '',
    });
  });

  router.get('/get_plugin_settings', async (req: Request, res: Response) => {
    const pluginName = req.query.plugin as string;
    try {
      const settings = PluginService.getPluginSettings(pluginName);
      res.send(settings);
    } catch (e) {
      res.send({ status: 'error', message: e });
    }
  });

  router.get('/get_plugin_settings_form', async (req: Request, res: Response) => {
    const pluginName = req.query.plugin as string;
    try {
      const form = PluginService.getPluginSettingsForm(pluginName);
      res.send(form);
    } catch (e) {
      res.send({ status: 'error', message: e });
    }
  });

  router.get('/get_plugin_events_form', async (req: Request, res: Response) => {
    const pluginName = req.query.plugin as string;
    try {
      const eventsForm = path.join(userDir, 'plugins', pluginName, 'events-form.json');
      const thisPluginForm =
        fs.existsSync(eventsForm) == true
          ? JSON.parse(fs.readFileSync(eventsForm, { encoding: 'utf8' }))
          : null;
      res.send(thisPluginForm);
    } catch (e) {
      res.send({ status: 'error', message: e });
    }
  });

  publicRouter.get('/public', (req: Request, res: Response) => {
    const platform = req.cookies.public_module;
    const accessToken = req.cookies.access_token;
    if (!platform || !accessToken) {
      res.status(401).send({ status: 'error', message: 'Unauthorized' });
      return;
    }
    const activePlugins = PluginService.getActivePlugins();
    let publicPlugins: string[] = [];
    for (let p in activePlugins) {
      if (activePlugins[p].hasPublic) {
        publicPlugins.push(p);
      }
    }
    res.send({ data: publicPlugins });
  });

  router.get('/public', (req: Request, res: Response) => {
    const activePlugins = PluginService.getActivePlugins();
    let publicPlugins: string[] = [];
    for (let p in activePlugins) {
      if (activePlugins[p].hasPublic) {
        publicPlugins.push(p);
      }
    }
    res.send({ data: publicPlugins });
  });

  router.get('/get_plugin/:pluginName', async (req: Request, res: Response) => {
    let plugin = {};
    let a = req.params.pluginName as string;
    let thisPlugin = fs.readFileSync(userDir + 's/' + a + '/settings.json', {
      encoding: 'utf8',
    });
    let thisPluginIcon = userDir + '/icons/' + a + '.png';

    let assetDir = path.join(userDir, 'web', 'overlay', a, 'assets');

    let thisPluginAssets = fs.existsSync(assetDir) == true ? fs.readdirSync(assetDir) : null;

    plugin = {
      settings: JSON.parse(thisPlugin),
      assets: thisPluginAssets,
      udpServers: OSCService.getUdpServers(),
      icon: thisPluginIcon,
    };

    res.send(plugin);
  });
}
