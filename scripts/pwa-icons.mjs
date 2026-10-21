// Resize the existing PNG for installation/splash screens. Never replace or redraw the source brand asset.
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';

const root = new URL('../public/', import.meta.url);
const source = `data:image/png;base64,${(await fs.readFile(new URL('favicon.png', root))).toString('base64')}`;
const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined,
  args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  for (const size of [192, 512]) {
    const data = await page.evaluate(async ({ source, size }) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, size, size);
      return canvas.toDataURL('image/png').split(',')[1];
    }, { source, size });
    await fs.writeFile(new URL(`icon-${size}.png`, root), Buffer.from(data, 'base64'));
    process.stdout.write(`icon-${size}.png: ${size}x${size}\n`);
  }
} finally { await browser.close(); }
