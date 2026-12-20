import fs from 'fs-extra';
import sharp from 'sharp';

/** Plugin icons are square PNGs. Most existing ones are 120x120, and the UI shows them at 100px. */
export const PLUGIN_ICON_SIZE = 120;

/**
 * A region of the source image, as fractions (0 to 1) of its width and height, measured on the
 * image as it is displayed - that is, after phone-photo rotation. Fractions rather than pixels
 * so the browser's idea of the image size and sharp's never have to agree.
 */
export interface IconCrop {
  left: number;
  top: number;
  width: number;
  height: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Turns any image sharp can read (PNG, JPEG, WebP, GIF, SVG, AVIF, TIFF) into a plugin icon:
 * a PNG at PLUGIN_ICON_SIZE squared. With a `crop` that region is what's used; without one the
 * image is scaled to cover the square and the overflow is cropped evenly from both sides, so the
 * middle of the picture is what you see. Transparency is kept, phone-photo rotation is applied,
 * and an animated GIF becomes its first frame.
 *
 * Written next to the destination and moved into place afterwards, so an image that fails to
 * convert never replaces the icon that's already there.
 */
export async function writePluginIcon(
  inputPath: string,
  outputPath: string,
  size = PLUGIN_ICON_SIZE,
  crop?: IconCrop,
) {
  const staging = `${outputPath}.converting`;
  try {
    const image = sharp(inputPath).rotate();

    if (crop) {
      const meta = await sharp(inputPath).metadata();
      // Orientations 5-8 are the sideways ones: the displayed width is the stored height.
      const sideways = (meta.orientation ?? 1) >= 5;
      const width = (sideways ? meta.height : meta.width) ?? 0;
      const height = (sideways ? meta.width : meta.height) ?? 0;
      if (width > 0 && height > 0) {
        const left = clamp(Math.round(crop.left * width), 0, width - 1);
        const top = clamp(Math.round(crop.top * height), 0, height - 1);
        image.extract({
          left,
          top,
          width: clamp(Math.round(crop.width * width), 1, width - left),
          height: clamp(Math.round(crop.height * height), 1, height - top),
        });
      }
    }

    await image
      .resize(size, size, { fit: 'cover', position: 'centre' })
      .png()
      .toFile(staging);
    await fs.move(staging, outputPath, { overwrite: true });
  } catch (e) {
    await fs.remove(staging);
    throw e;
  }
}
