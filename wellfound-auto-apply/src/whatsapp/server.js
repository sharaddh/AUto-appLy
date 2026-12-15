import http from 'node:http';

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

/**
 * Local authenticated API for D:\apply / operators. Token comes from the
 * configured env var (config.whatsapp.apiTokenEnv) or an explicit token.
 * Without a configured token every non-health route fails closed (401).
 */
export function startWhatsAppServer({ service, knowledgeBase, config, logger, host = '127.0.0.1', token = null }) {
  const port = Number(config?.whatsapp?.port ?? 3142);
  const envName = config?.whatsapp?.apiTokenEnv || 'WHATSAPP_API_TOKEN';
  const expectedToken = token || process.env[envName] || null;

  const server = http.createServer(async (req, res) => {
    let pathname = '/';
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      pathname = url.pathname;

      if (pathname === '/health') {
        return sendJson(res, 200, { ok: true, mode: config?.whatsapp?.mode || 'mock', authenticated: !!expectedToken });
      }
      if (!expectedToken || req.headers['x-whatsapp-token'] !== expectedToken) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }

      if (pathname === '/api/whatsapp/questions' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await service.handleInbound({ from: body.from || null, text: body.text || body.question || '' });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/whatsapp/pending' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, pending: knowledgeBase.listPending() });
      }
      if (pathname === '/api/whatsapp/reply' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await service.learnAndReply({ questionId: body.questionId || null, question: body.question || body.text || null, answer: body.answer, from: body.from || null });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (pathname === '/api/whatsapp/knowledge' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, entries: knowledgeBase.listEntries() });
      }
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      logger?.error?.('WhatsApp API request error', { path: pathname, error: err.message });
      return sendJson(res, 500, { ok: false, error: err.message || 'Internal server error' });
    }
  });

  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const close = () => new Promise((resolve, reject) => {
    for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
    if (!server.listening) return resolve();
    server.close((err) => (err ? reject(err) : resolve()));
  });

  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err?.code === 'EADDRINUSE') err.message = `WhatsApp API port ${port} is already in use.`;
      reject(err);
    });
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const url = `http://${host}:${actualPort}`;
      logger?.info?.(`WhatsApp API: ${url}`);
      resolve({ server, port: actualPort, host, url, close });
    });
  });
}
