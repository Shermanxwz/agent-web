// Explicitly opt-in, loopback-only UI fixture. No App Server/MCP/provider connection.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.env.CWEB_UI_FIXTURE !== '1') throw new Error('Test-only: set CWEB_UI_FIXTURE=1');
const root = new URL('../', import.meta.url);
const assets = new Map(['/styles.css', '/native.css', '/product.css', '/product.js', '/theme.js', '/collections.css', '/collections.js', '/worker-integration.js', '/overlay-focus.js', '/plan-mode-state.js', '/mcp-app.css', '/mcp-app-core.js', '/mcp-app-host.js', '/mcp-sandbox-proxy.js', '/mcp-sandbox-proxy.html', '/mcp-sandbox-proxy-runtime.js', '/favicon.png'].map(assetPath => [assetPath, `public${assetPath}`]));
assets.set('/ui-fixture.js', 'test/fixtures/ui-fixture.js');
assets.set('/product-fixture.js', 'test/fixtures/product-fixture.js');
assets.set('/worker-panel-fixture.js', 'test/fixtures/worker-panel-fixture.js');
assets.set('/viewport.js', 'public/viewport.js');
const panelHtmlPath = path.resolve(process.env.DWMCP_PANEL_HTML || path.join(fileURLToPath(root), '..', 'Delegation-Worker-MCP', 'app', 'control.html'));
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      const view = url.searchParams.get('view');
      const entry = view === 'product' ? 'product-fixture' : view === 'worker-panel' ? 'worker-panel-fixture' : 'ui-fixture';
      const html = (await fs.readFile(new URL('public/index.html', root), 'utf8'))
        .replace('src="/app.js"', `src="/${entry}.js"`)
        .replace('<script type="module" src="/collections.js"></script>', '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return;
    }
    if (url.pathname === '/fixture/worker-panel.html') {
      const html = await fs.readFile(panelHtmlPath);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return;
    }
    const path = assets.get(url.pathname);
    if (!path) { res.writeHead(404); res.end('Fixture: no backend'); return; }
    const contentType = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.html') ? 'text/html; charset=utf-8' : 'image/png';
    res.writeHead(200, { 'content-type': contentType });
    res.end(await fs.readFile(fileURLToPath(new URL(path, root))));
  } catch { res.writeHead(500); res.end('Fixture load failed'); }
});
server.listen(0, '127.0.0.1', () => console.log(`UI_FIXTURE http://127.0.0.1:${server.address().port}`));
