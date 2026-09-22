// Explicitly opt-in, loopback-only UI fixture. No App Server/MCP/provider connection.
import http from 'node:http';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
if (process.env.CWEB_UI_FIXTURE !== '1') throw new Error('Test-only: set CWEB_UI_FIXTURE=1');
const root = new URL('../', import.meta.url);
const assets = new Map(['/styles.css', '/native.css', '/worker-integration.js', '/overlay-focus.js', '/plan-mode-state.js', '/favicon.png'].map(path => [path, `public${path}`]));
assets.set('/ui-fixture.js', 'test/fixtures/ui-fixture.js');
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/') {
      const html = (await fs.readFile(new URL('public/index.html', root), 'utf8'))
        .replace('src="/app.js"', 'src="/ui-fixture.js"')
        .replace('</head>', '<link rel="stylesheet" href="/native.css"></head>');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return;
    }
    const path = assets.get(req.url);
    if (!path) { res.writeHead(404); res.end('Fixture: no backend'); return; }
    res.writeHead(200, { 'content-type': path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'image/png' });
    res.end(await fs.readFile(fileURLToPath(new URL(path, root))));
  } catch { res.writeHead(500); res.end('Fixture load failed'); }
});
server.listen(0, '127.0.0.1', () => console.log(`UI_FIXTURE http://127.0.0.1:${server.address().port}`));
