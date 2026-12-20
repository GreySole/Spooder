import chmodr from 'chmodr';
import express, { Request, Response } from 'express';
import fs from 'fs-extra';
import path from 'path';
import { KeyedObject, userDir } from '../../../Types';
import { webLog } from '../../Logging';
import PluginIconService from '../../service/PluginIconService';
import { PLUGIN_ICON_SIZE } from '../../util/ImageUtil';

export function registerAssetRoutes(router: express.Router) {
  router.post('/delete_plugin_asset', async (req: Request, res: Response) => {
    const pluginName = req.body.pluginName;
    const assetPath = req.body.assetName;
    const fileStatus = 'SUCCESS';

    const assetDir = path.join(userDir, 'web', 'assets', pluginName, assetPath, '..');
    const assetFile = path.join(userDir, 'web', 'assets', pluginName, assetPath);
    fs.rmSync(assetFile, { recursive: true });
    const thisPluginAssets = fs.existsSync(assetDir) == true ? fs.readdirSync(assetDir) : null;

    res.send({
      status: fileStatus,
      newAssets: thisPluginAssets,
    });
  });

  router.post('/get_plugin_assets', async (req: Request, res: Response) => {
    const pluginName = req.body.pluginname;
    const mainDir = path.join(userDir, 'web', 'assets', pluginName);
    const results = {} as KeyedObject;
    const walk = function (dir: string, done: (a: any, b?: any) => void) {
      fs.readdir(dir, function (err: any, list: any) {
        if (err) return done(err);
        var pending = list.length;
        let foldername = dir.substring(mainDir.length + 1);
        if (foldername == '') {
          foldername = 'root';
        }
        if (!pending) return done(null, results);
        list.forEach(function (file: string) {
          //file = path.resolve(dir, file); <-- Makes double backslash paths on Windows >.<
          file = dir + '/' + file;
          fs.stat(file, function (err: any, stat: any) {
            let filename = file.substring(mainDir.length + 1);
            if (stat && stat.isDirectory()) {
              walk(file, function (err, res) {
                if (!--pending) done(null, results);
              });
            } else {
              if (results[foldername] == null) {
                results[foldername] = [];
              }
              results[foldername].push(filename);
              if (!--pending) done(null, results);
            }
          });
        });
      });
    };
    walk(path.join(userDir, 'web', 'assets', pluginName), (err, results) => {
      res.send({ status: 'OK', dirs: results });
    });
  });

  router.get('/browse_plugin_assets', async (req: Request, res: Response) => {
    const currentPath = req.query.folder as string;
    const pluginName = req.query.pluginname as string;

    if (!fs.existsSync(path.join(userDir, 'web', 'assets', pluginName))) {
      fs.mkdirSync(path.join(userDir, 'web', 'assets', pluginName));
    }

    if (!fs.existsSync(path.join(userDir, 'web', 'assets', pluginName, currentPath))) {
      res.send({ status: 'EMPTY', dirs: [] });
      return;
    }

    const dirs =
      fs.existsSync(path.join(userDir, 'web', 'assets', pluginName, currentPath)) == true
        ? fs.readdirSync(path.join(userDir, 'web', 'assets', pluginName, currentPath))
        : [];

    dirs.forEach((value, index, array) => {
      array[index] = currentPath === '/' ? `${value}` : `${currentPath}/${value}`;
    });

    res.send({ status: 'ok', dirs: dirs });
  });

  router.post('/upload_plugin_asset', async (req: Request, res: Response) => {
    try {
      if (!req.files) {
        webLog('NO FILES FOUND');
        res.send({
          status: false,
          message: 'No file uploaded',
        });
      } else {
        const uploadedFiles = req.files as Express.Multer.File[];
        const pluginName = req.body.pluginName;
        const assetPath = req.body.assetPath;

        const assetDir = path.join(userDir, 'web', 'assets', pluginName, assetPath);

        if (!fs.existsSync(assetDir)) {
          fs.mkdirSync(assetDir);
        }

        uploadedFiles.forEach(async (file) => {
          const assetFile = path.join(assetDir, file.originalname);
          console.log('COPYING', file, file.buffer);
          await fs.move(file.path, assetFile, { overwrite: true });
          chmodr(assetFile, 0o777, (err) => {
            if (err) throw err;
          });
        });

        webLog('COMPLETE!');

        res.send({
          status: true,
          message: 'File Upload Success',
        });
      }
    } catch (e) {
      console.error(e);
    }
  });

  // Takes any image and makes it the plugin's icon: a square PNG, scaled and centre-cropped.
  // For a plugin in dev mode that replaces its real icon; for any other plugin it is saved as
  // an override that updates leave alone (see PluginIconService).
  router.post('/upload_plugin_icon', async (req: Request, res: Response) => {
    const upload = req.file as Express.Multer.File | undefined;
    if (!upload) {
      res.status(400).send({ status: 'error', message: 'No file uploaded' });
      return;
    }

    try {
      // Optional crop from the Web UI's crop tool: fractions of the image, 0 to 1.
      const fraction = (value: unknown) => {
        const n = Number(value);
        return value !== undefined && value !== '' && Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
      };
      const [left, top, width, height] = ['cropLeft', 'cropTop', 'cropWidth', 'cropHeight'].map((k) =>
        fraction(req.body[k]),
      );
      const crop =
        left !== null && top !== null && width !== null && height !== null && width > 0 && height > 0
          ? { left, top, width, height }
          : undefined;

      const mode = await PluginIconService.save(String(req.body.pluginName ?? ''), upload.path, crop);
      res.send({
        status: 'ok',
        mode,
        message:
          mode === 'replaced'
            ? `Icon replaced (${PLUGIN_ICON_SIZE}x${PLUGIN_ICON_SIZE})`
            : `Custom icon saved (${PLUGIN_ICON_SIZE}x${PLUGIN_ICON_SIZE}). Updates won't change it.`,
      });
    } catch (e: any) {
      webLog('Plugin icon upload failed:', e?.message ?? e);
      res.status(400).send({
        status: 'error',
        message: /unsupported image format|Input file|Input buffer/i.test(e?.message ?? '')
          ? "That file isn't an image Spooder can read."
          : (e?.message ?? 'Could not save the icon'),
      });
    } finally {
      // Multer's temp copy: converted from, never moved.
      await fs.remove(upload.path).catch(() => undefined);
    }
  });

  // Drops the user's own icon so the plugin shows its packaged one again.
  router.post('/reset_plugin_icon', async (req: Request, res: Response) => {
    try {
      await PluginIconService.clearOverride(String(req.body.pluginName ?? ''));
      res.send({ status: 'ok' });
    } catch (e: any) {
      res.status(400).send({ status: 'error', message: e?.message ?? 'Could not reset the icon' });
    }
  });
}
