import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = file => fs.readFileSync(new URL(`../public/${file}`, import.meta.url));

test('installed app declares a fixed dark splash and reuses the original Codex icon', () => {
  const html = read('index.html').toString();
  const href = html.match(/<link rel="manifest" href="([^"]+)"/)?.[1];
  assert.ok(href, 'the launch manifest must be discoverable before scripts run');
  const manifest = JSON.parse(read(new URL(href, 'https://codex-web.invalid').pathname.slice(1)));
  assert.equal(manifest.name, 'Codex Web');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.background_color, '#191b18');
  assert.equal(manifest.theme_color, '#191b18');
  assert.deepEqual(manifest.icons, [192, 512].map(size => ({
    src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any',
  })));
  for (const size of [192, 512]) {
    const png = read(`icon-${size}.png`);
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
});
