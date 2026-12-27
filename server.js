import http from 'node:http';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { onRequest } from './functions/api/ranking.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT) || 8080;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Only serve public game assets (never server code, configs, or data files).
const ALLOWED_FILES = new Set([
  'index.html',
  'icon.png',
  'three.module.min.js',
]);
const ALLOWED_PREFIXES = ['addons/'];

function resolveDataDir() {
  if (process.env.RANKINGS_FILE) {
    return path.dirname(path.resolve(process.env.RANKINGS_FILE));
  }
  const preferred = path.join(__dirname, 'data');
  try {
    fssync.mkdirSync(preferred, { recursive: true });
    fssync.accessSync(preferred, fssync.constants.W_OK);
    return preferred;
  } catch {
    const fallback = '/tmp/street-racer-ham-data';
    fssync.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

function createFileBucket(dataDir) {
  const customFile = process.env.RANKINGS_FILE ? path.resolve(process.env.RANKINGS_FILE) : null;
  const cache = new Map();
  let lock = Promise.resolve();

  const fileForKey = (key) => {
    if (customFile) return customFile;
    const safeName = path.basename(key);
    return path.join(dataDir, safeName);
  };

  const computeEtag = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

  const loadEntry = async (key) => {
    if (cache.has(key)) return cache.get(key);
    try {
      const buf = await fs.readFile(fileForKey(key));
      const text = buf.toString('utf8');
      const entry = { text, etag: computeEtag(buf) };
      cache.set(key, entry);
      return entry;
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  };

  return {
    async get(key) {
      const entry = await loadEntry(key);
      if (!entry) return null;
      return {
        etag: entry.etag,
        async json() {
          return JSON.parse(entry.text);
        },
        async text() {
          return entry.text;
        },
      };
    },
    async put(key, value, options = {}) {
      const run = async () => {
        const current = await loadEntry(key);
        const onlyIf = options.onlyIf || {};

        if (onlyIf.etagMatches && (!current || current.etag !== onlyIf.etagMatches)) {
          const err = new Error('Precondition failed (etag mismatch)');
          err.status = 412;
          throw err;
        }
        if (onlyIf.etagDoesNotMatch === '*' && current) {
          const err = new Error('Precondition failed (object already exists)');
          err.status = 412;
          throw err;
        }

        const text = typeof value === 'string' ? value : String(value);
        const buf = Buffer.from(text, 'utf8');
        const etag = computeEtag(buf);
        const target = fileForKey(key);
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;

        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(tmp, buf);
        await fs.rename(tmp, target);

        cache.set(key, { text, etag });
        return { etag };
      };

      const next = lock.then(run, run);
      lock = next.catch(() => {});
      return next;
    },
  };
}

const dataDir = resolveDataDir();
const bucket = createFileBucket(dataDir);
const env = { RANKINGS: bucket };

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const maxBytes = 1024 * 1024;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleApiRanking(req, res, url) {
  const method = req.method || 'GET';
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }

  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'ng' }));
      return;
    }
  }

  const request = new Request(url.toString(), { method, headers, body });
  const response = await onRequest({ request, env });

  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));

  if (method === 'HEAD') {
    res.end();
    return;
  }
  const ab = await response.arrayBuffer();
  res.end(Buffer.from(ab));
}

function isAllowedStaticPath(relPath) {
  if (ALLOWED_FILES.has(relPath)) return true;
  return ALLOWED_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

async function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (relPath.includes('\0') || relPath.includes('\\') || relPath.split('/').includes('..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!isAllowedStaticPath(relPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const filePath = path.resolve(__dirname, relPath);
  if (!filePath.startsWith(__dirname + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl = relPath === 'index.html' ? 'no-cache' : 'public, max-age=86400';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': cacheControl,
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    fssync.createReadStream(filePath).pipe(res);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || `${HOST}:${PORT}`;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const url = new URL(req.url || '/', `${proto}://${host}`);

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }

    if (url.pathname === '/api/ranking') {
      await handleApiRanking(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    await serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('Unhandled request error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Internal Server Error');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Street Racer Ham listening on http://${HOST}:${PORT} (data: ${dataDir})`);
});
