import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Text } from '../integrations/resumePipeline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (res.headersSent) return;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (res.headersSent) return;
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function contentTypeFor(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

export function startDashboard({ store, config, rootDir: _rootDir, logger, host = '127.0.0.1' }) {
  const publicDir = path.resolve(__dirname, 'public');
  const port = Number(config?.dashboard?.port ?? 3141);

  const server = http.createServer((req, res) => {
    let pathname = '/';
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      pathname = url.pathname;

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }

      if (pathname === '/api/stats') {
        return sendJson(res, 200, { ok: true, stats: store.getStats() });
      }
      if (pathname === '/api/jobs') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)));
        const eligibleOnly = url.searchParams.get('eligible') === '1';
        const jobs = store.listJobs({ limit, eligibleOnly }).map((j) => {
          const currentJdHash = j.description ? sha256Text(String(j.description).trim()) : null;
          return {
            ...j,
            tags: JSON.parse(j.tags_json || '[]'),
            reasons: JSON.parse(j.reasons_json || '[]'),
            breakdown: JSON.parse(j.breakdown_json || '{}'),
            artifact_meta: JSON.parse(j.artifact_selection_meta_json || 'null'),
            artifact_available_files: JSON.parse(j.artifact_available_files_json || '[]'),
            artifact_fit_reasons: JSON.parse(j.artifact_fit_reasons_json || '[]'),
            artifact_fit_metrics: JSON.parse(j.artifact_fit_metrics_json || 'null'),
            current_jd_hash: currentJdHash,
            artifact_jd_matches_current: !!(j.artifact_jd_hash && currentJdHash && j.artifact_jd_hash === currentJdHash)
          };
        });
        return sendJson(res, 200, { ok: true, jobs });
      }
      if (pathname === '/api/applications') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 200)));
        const apps = store.listApplications({ limit }).map((a) => ({
          ...a,
          answers: JSON.parse(a.answers_json || '{}'),
          artifact_fit_reasons: JSON.parse(a.artifact_fit_reasons_json || '[]')
        }));
        return sendJson(res, 200, { ok: true, applications: apps });
      }
      if (pathname === '/api/artifacts') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 200)));
        const artifacts = store.listResumeArtifacts({ limit }).map((a) => ({
          ...a,
          selection_meta: JSON.parse(a.selection_meta_json || 'null'),
          available_files: JSON.parse(a.available_files_json || '[]'),
          fit_reasons: JSON.parse(a.fit_reasons_json || '[]'),
          fit_metrics: JSON.parse(a.fit_metrics_json || 'null')
        }));
        return sendJson(res, 200, { ok: true, artifacts });
      }
      if (pathname === '/api/events') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)));
        const events = store.listRecentEvents(limit).map((e) => ({ ...e, meta: JSON.parse(e.meta_json || 'null') }));
        return sendJson(res, 200, { ok: true, events });
      }
      if (pathname === '/api/config') {
        const safe = JSON.parse(JSON.stringify(config || {}));
        if (safe.llm) safe.llm.apiKeyEnv = config?.llm?.apiKeyEnv || 'OPENAI_API_KEY';
        return sendJson(res, 200, { ok: true, config: safe });
      }

      // Static files
      let filePath = pathname === '/' ? path.join(publicDir, 'index.html') : path.join(publicDir, pathname);
      const normalized = path.normalize(filePath);
      if (!normalized.startsWith(publicDir)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(normalized) || fs.statSync(normalized).isDirectory()) {
        filePath = path.join(publicDir, 'index.html');
      } else {
        filePath = normalized;
      }
      return sendFile(res, filePath, contentTypeFor(filePath));
    } catch (err) {
      logger?.error?.('Dashboard request error', { path: pathname, error: err.message });
      return sendJson(res, 500, { ok: false, error: err.message || 'Internal server error' });
    }
  });

  // Track sockets so shutdown doesn't hang on keep-alive connections.
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('clientError', (err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      // ignore
    }
    logger?.warn?.('Dashboard client error', { error: err?.message || String(err) });
  });

  const close = () => new Promise((resolve, reject) => {
    if (!server.listening) {
      for (const socket of sockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      resolve();
      return;
    }
    for (const socket of sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err?.code === 'EADDRINUSE') {
        err.message = `Dashboard port ${port} is already in use. Change dashboard.port in config.json or stop the other process.`;
      }
      reject(err);
    });
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const url = `http://${host}:${actualPort}`;
      logger?.info?.(`Dashboard: ${url}`);
      resolve({
        server,
        port: actualPort,
        host,
        url,
        close
      });
    });
  });
}
