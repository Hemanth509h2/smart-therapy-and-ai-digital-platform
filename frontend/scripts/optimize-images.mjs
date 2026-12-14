#!/usr/bin/env node
// Converts large PNG/JPEG files under public/assets to WebP, next to the
// original (same name, .webp extension). Run from the frontend folder:
//
//   node scripts/optimize-images.mjs            # convert
//   node scripts/optimize-images.mjs --dry-run  # list what would change
//
// - Only files over 300 KB are touched; small icons and sprites stay as they are.
// - Scene art wider than 1920 px is scaled down to 1920 px (it is painted as a
//   cover background, never larger than the viewport).
// - Sprite sheets and cut-out assets (anything inside an "... assets" /
//   "Asset ..." folder) keep their exact pixel size: the modules crop them with
//   pixel offsets measured on the original sheet.
// - Transparency is kept losslessly (alphaQuality 100); colour is lossy q80.
// - Originals are NOT deleted here. Update the references in src to .webp,
//   check nothing points at the old file any more, then remove it.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const ROOT = path.resolve('public/assets');
const MIN_BYTES = 300 * 1024;
const MAX_WIDTH = 1920;
const QUALITY = 80;
const dryRun = process.argv.includes('--dry-run');

const isSpriteFolder = (file) =>
  path
    .relative(ROOT, path.dirname(file))
    .split(path.sep)
    .some((part) => /\bassets?$/i.test(part) || /^asset\b/i.test(part));

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(png|jpe?g)$/i.test(entry.name)) yield full;
  }
}

let before = 0;
let after = 0;
let count = 0;
for await (const file of walk(ROOT)) {
  const { size } = await stat(file);
  if (size <= MIN_BYTES) continue;
  const out = file.replace(/\.(png|jpe?g)$/i, '.webp');
  const meta = await sharp(file).metadata();
  const resize = !isSpriteFolder(file) && (meta.width ?? 0) > MAX_WIDTH;
  const rel = path.relative(process.cwd(), file);
  if (dryRun) {
    console.log(`${(size / 1048576).toFixed(2)} MB  ${rel}${resize ? `  (resize ${meta.width}px -> ${MAX_WIDTH}px)` : ''}`);
    continue;
  }
  let pipeline = sharp(file);
  if (resize) pipeline = pipeline.resize({ width: MAX_WIDTH, withoutEnlargement: true });
  const info = await pipeline.webp({ quality: QUALITY, alphaQuality: 100, effort: 6 }).toFile(out);
  before += size;
  after += info.size;
  count += 1;
  console.log(
    `${(size / 1048576).toFixed(2)} MB -> ${(info.size / 1048576).toFixed(2)} MB  ${path.relative(process.cwd(), out)}`
  );
}
if (!dryRun) {
  console.log(
    `\n${count} files: ${(before / 1048576).toFixed(1)} MB -> ${(after / 1048576).toFixed(1)} MB`
  );
}
