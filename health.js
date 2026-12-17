// Optional HTTP health endpoint. Started only when PORT is set, so a normal
// `node src/index.js` run behaves exactly as before.
import { createServer } from 'node:http';
import { status } from './status.js';

const OK_PATHS = new Set(['/', '/health', '/healthz', '/status']);

export function startHealthServer({ port, logger = console, getStatus = () => status }) {
  const server = createServer((req, res) => {
    const path = String(req.url || '/').split('?')[0];
    if (req.method === 'GET' && OK_PATHS.has(path)) {
      const body = JSON.stringify({
        status: 'ok',
        uptimeSeconds: Math.round(process.uptime()),
        whatsapp: getStatus().whatsapp,
        since: getStatus().since,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  server.on('error', (error) => {
    logger.error({ err: error, port }, 'the health server could not listen; the bot keeps running');
  });

  server.listen(port, '0.0.0.0', () => {
    logger.info(`health server listening on http://0.0.0.0:${port}/`);
  });

  return server;
}
