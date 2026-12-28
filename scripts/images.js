// Image pipeline: src/assets/img/src/* → dist/assets/img/
// Raster sources get AVIF + WebP + a fallback in their own format. sharp drops all
// metadata (EXIF, XMP, IPTC) unless told to keep it, and we never tell it to.
// SVGs are copied as-is. Returns a manifest keyed by file basename.

import { readdir, mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const RASTER = new Set(['.png', '.jpg', '.jpeg']);
const MAX_WIDTH = 960; // largest display is ~440 CSS px; 960 covers 2x screens
const SMALL_WIDTH = 480; // phones: a ~320 CSS px slot at 1.5x
// Fixed-size images drawn at half their source width (the header/footer logo): they get a 1x
// variant and density descriptors, so 1x screens skip the 2x file.
const DENSITY = new Set(['logo']);
// The 2x file is always drawn at half size or less, which hides stronger compression. The logo
// loads alongside the headline on phones, so its weight shows up directly in LCP.
const DENSE_AVIF = { quality: 40, effort: 9, chromaSubsampling: '4:2:0' };

export async function processImages(srcDir, outDir, publicPrefix) {
  await mkdir(outDir, { recursive: true });
  const manifest = {};
  let entries = [];
  try {
    entries = await readdir(srcDir);
  } catch {
    return manifest;
  }

  for (const file of entries) {
    const ext = path.extname(file).toLowerCase();
    const name = path.basename(file, path.extname(file));
    const input = path.join(srcDir, file);

    if (ext === '.svg') {
      await copyFile(input, path.join(outDir, file));
      manifest[name] = { svg: `${publicPrefix}/${file}` };
      continue;
    }
    if (!RASTER.has(ext)) continue;

    const meta = await sharp(input).metadata();
    const width = Math.min(meta.width, MAX_WIDTH);
    const height = Math.round((meta.height * width) / meta.width);
    const fallbackExt = ext === '.png' ? 'png' : 'jpg';
    // Honor orientation, convert to sRGB using any embedded profile (phone photos are often
    // Display P3 — dropping the profile without converting shifts skin tones), cap width.
    // Metadata, including the profile, is dropped on output.
    const base = sharp(input).rotate().toColourspace('srgb').resize({ width, withoutEnlargement: true });

    await Promise.all([
      base.clone().avif(DENSITY.has(name) ? DENSE_AVIF : { quality: 55, effort: 6 }).toFile(path.join(outDir, `${name}.avif`)),
      base.clone().webp({ quality: 80 }).toFile(path.join(outDir, `${name}.webp`)),
      fallbackExt === 'png'
        ? // Large PNG fallbacks (renders) are quantized; small ones (the logo) stay lossless.
          base.clone().png({ compressionLevel: 9, palette: width > 400 && !DENSITY.has(name), quality: 90, dither: 0.8 }).toFile(path.join(outDir, `${name}.png`))
        : base.clone().jpeg({ quality: 80, mozjpeg: true }).toFile(path.join(outDir, `${name}.jpg`)),
    ]);

    manifest[name] = {
      avif: `${publicPrefix}/${name}.avif`,
      webp: `${publicPrefix}/${name}.webp`,
      fallback: `${publicPrefix}/${name}.${fallbackExt}`,
      width,
      height,
    };

    if (DENSITY.has(name)) {
      const half = Math.round(width / 2);
      const oneX = sharp(input).rotate().toColourspace('srgb').resize({ width: half });
      await Promise.all([
        oneX.clone().avif({ quality: 60, effort: 6 }).toFile(path.join(outDir, `${name}-1x.avif`)),
        oneX.clone().webp({ quality: 85 }).toFile(path.join(outDir, `${name}-1x.webp`)),
      ]);
      manifest[name].densityAvif = `${publicPrefix}/${name}-1x.avif 1x, ${publicPrefix}/${name}.avif 2x`;
      manifest[name].densityWebp = `${publicPrefix}/${name}-1x.webp 1x, ${publicPrefix}/${name}.webp 2x`;
      continue;
    }

    // Wide images also get a small variant; the picture partial offers both via srcset so
    // phones download the small one.
    if (width > SMALL_WIDTH * 1.25) {
      const small = sharp(input).rotate().toColourspace('srgb').resize({ width: SMALL_WIDTH });
      await Promise.all([
        small.clone().avif({ quality: 55, effort: 6 }).toFile(path.join(outDir, `${name}-${SMALL_WIDTH}.avif`)),
        small.clone().webp({ quality: 80 }).toFile(path.join(outDir, `${name}-${SMALL_WIDTH}.webp`)),
      ]);
      manifest[name].srcsetAvif = `${publicPrefix}/${name}-${SMALL_WIDTH}.avif ${SMALL_WIDTH}w, ${publicPrefix}/${name}.avif ${width}w`;
      manifest[name].srcsetWebp = `${publicPrefix}/${name}-${SMALL_WIDTH}.webp ${SMALL_WIDTH}w, ${publicPrefix}/${name}.webp ${width}w`;
    }
  }
  return manifest;
}
