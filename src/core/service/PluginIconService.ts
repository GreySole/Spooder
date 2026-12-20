import chmodr from 'chmodr';
import { NextFunction, Request, Response } from 'express';
import fs from 'fs-extra';
import path from 'path';
import { userDir } from '../../Types';
import { IconCrop, writePluginIcon } from '../util/ImageUtil';
import PluginService from './PluginService';
import ReleaseService from './ReleaseService';

// Plugin icons live in two places:
//
//   web/icons/<name>.png            the plugin's own icon. An install or update from a package
//                                   overwrites it with the package's icon.png, and a release
//                                   ships it.
//   web/icons/overrides/<name>.png  the user's own icon for a plugin they installed. Updates
//                                   never touch it, and it is served instead of the packaged
//                                   icon wherever /icons/<name>.png is requested.
//
// Which one an upload goes to depends on whether the user is developing the plugin (dev mode):
// someone building a plugin is changing its real icon, while someone who just installed it is
// only choosing how it looks for them.

const iconDir = path.join(userDir, 'web', 'icons');
const overrideDir = path.join(iconDir, 'overrides');

const iconPath = (name: string) => path.join(iconDir, `${name}.png`);
const overridePath = (name: string) => path.join(overrideDir, `${name}.png`);

export type IconUploadMode = 'replaced' | 'override';

export default class PluginIconService {
  /** Names become file names, so they can't be allowed to climb out of the icons folder. */
  static isValidName(name: unknown): name is string {
    return typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith('.');
  }

  static hasOverride(name: string): boolean {
    return PluginIconService.isValidName(name) && fs.existsSync(overridePath(name));
  }

  /**
   * Saves an uploaded image (any format sharp reads) as the plugin's icon.
   * In dev mode it replaces the plugin's real icon - and the clone's, if the plugin is
   * developed in a separate repo - and drops any override, which would otherwise keep hiding it.
   * Otherwise it becomes the override.
   */
  static async save(name: string, uploadPath: string, crop?: IconCrop): Promise<IconUploadMode> {
    if (!PluginIconService.isValidName(name)) throw new Error('Invalid plugin name');
    fs.ensureDirSync(overrideDir);

    if (PluginService.isPluginInDevMode(name)) {
      await writePluginIcon(uploadPath, iconPath(name), undefined, crop);
      chmodr(iconPath(name), 0o777, () => undefined);
      await fs.remove(overridePath(name));

      // A plugin developed in its own clone ships the clone's icon.png, not the installed copy.
      const clone = ReleaseService.getLinkedRepoDir(name);
      if (clone) await fs.copy(iconPath(name), path.join(clone, 'icon.png'), { overwrite: true });
      return 'replaced';
    }

    await writePluginIcon(uploadPath, overridePath(name), undefined, crop);
    chmodr(overridePath(name), 0o777, () => undefined);
    return 'override';
  }

  /** Back to the packaged icon. */
  static async clearOverride(name: string) {
    if (!PluginIconService.isValidName(name)) throw new Error('Invalid plugin name');
    await fs.remove(overridePath(name));
  }

  /** Express middleware for /icons: serves a plugin's override in place of its packaged icon. */
  static serveOverrides(req: Request, res: Response, next: NextFunction) {
    const file = req.path.replace(/^\//, '');
    const name = file.endsWith('.png') ? file.slice(0, -4) : '';
    if (name && PluginIconService.hasOverride(name)) {
      // Revalidate every time, so removing the override shows the packaged icon straight away.
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.resolve(overridePath(name)));
      return;
    }
    next();
  }
}
