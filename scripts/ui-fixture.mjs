// Explicitly opt-in, loopback-only UI fixture. No App Server/MCP/provider connection.
import http from 'node:http';
import { companions } from '../public/companion-identity.js';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
if (process.env.CWEB_UI_FIXTURE !== '1') throw new Error('Test-only: set CWEB_UI_FIXTURE=1');
const root = new URL('../', import.meta.url);
const assets = new Map(['/styles.css', '/native.css', '/product.css', '/product.js', '/theme.js', '/schedules.js','/schedules.css','/collections.css', '/collections.js', '/native-agents.js', '/overlay-focus.js', '/plan-mode-state.js', '/mcp-app.css', '/mcp-app-core.js', '/mcp-app-host.js', '/mcp-sandbox-proxy.js', '/mcp-sandbox-proxy.html', '/mcp-sandbox-proxy-runtime.js', '/favicon.png', '/conversation-header.css', '/jarvis.css', '/jarvis.js', '/dots.css', '/dots.js', '/gemini.js', '/companion-queue.js', '/companion-timeline.js', '/timeline-scroll.js', '/attachment-uploads.js', '/usage-billing.css', '/usage-billing.js', '/markdown-render.js',
  '/conversation-documents.js', '/conversation-file-refs.js', '/conversation-files.js', '/conversation-files.css'].map(assetPath => [assetPath, `public${assetPath}`]));
assets.set('/gemini-channels.js', 'public/gemini-channels.js');
assets.set('/companion-topics.js', 'public/companion-topics.js');
assets.set('/companion-topics.css', 'public/companion-topics.css');
assets.set('/companion-interactions.js', 'public/companion-interactions.js');
assets.set('/dots-binding.js', 'public/dots-binding.js');
assets.set('/companion-identity.js', 'public/companion-identity.js');
assets.set('/ui-fixture.js', 'test/fixtures/ui-fixture.js');
assets.set('/companion-review.js', 'public/companion-review.js');
assets.set('/companion-run.js', 'public/companion-run.js');
assets.set('/companion-inline-review.js', 'public/companion-inline-review.js');
assets.set('/companion-review.css', 'public/companion-review.css');
assets.set('/companion-content.js', 'public/companion-content.js');
assets.set('/companion-messages.js', 'public/companion-messages.js');
assets.set('/gemini-timeline.js', 'public/gemini-timeline.js');
assets.set('/product-fixture.js', 'test/fixtures/product-fixture.js');
assets.set('/viewport.js', 'public/viewport.js');
assets.set('/runtime-details.js', 'public/runtime-details.js');
assets.set('/settings-nav.js', 'public/settings-nav.js');
assets.set('/task-notifications.js', 'public/task-notifications.js');
assets.set('/notifications-sw.js', 'public/notifications-sw.js');
for (const icon of ['codex.svg', 'antigravity.svg', 'deepseek.svg']) assets.set(`/platform-icons/${icon}`, `public/platform-icons/${icon}`);
for (const { avatar } of Object.values(companions)) {
  const [pathname] = avatar.split('?');
  assets.set(pathname, 'public' + pathname);
}
assets.set('/manifest.json', 'public/manifest.json');
for (const size of [192, 512]) assets.set(`/icon-${size}.png`, `public/icon-${size}.png`);
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      const view = url.searchParams.get('view');
      const entry = view === 'product' ? 'product-fixture' : 'ui-fixture';
      const html = (await fs.readFile(new URL('public/index.html', root), 'utf8'))
        .replace('src="/app.js"', `src="/${entry}.js"`)
        .replace('<script type="module" src="/collections.js"></script>', '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return;
    }
    const path = assets.get(url.pathname);
    if (!path) { res.writeHead(404); res.end('Fixture: no backend'); return; }
    const contentType = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.html') ? 'text/html; charset=utf-8' : path.endsWith('.json') ? 'application/json' : path.endsWith('.svg') ? 'image/svg+xml' : path.endsWith('.ico') ? 'image/x-icon' : 'image/png';
    res.writeHead(200, { 'content-type': contentType });
    res.end(await fs.readFile(fileURLToPath(new URL(path, root))));
  } catch { res.writeHead(500); res.end('Fixture load failed'); }
});
server.listen(0, '127.0.0.1', () => console.log(`UI_FIXTURE http://127.0.0.1:${server.address().port}`));
