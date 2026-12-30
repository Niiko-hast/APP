'use strict';

const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 10000);
const MAX_PAYLOAD_BYTES = Number(process.env.MAX_PAYLOAD_BYTES || 256 * 1024); // 256 KB
const MAX_INBOX_PER_USER = Number(process.env.MAX_INBOX_PER_USER || 100);
const INBOX_TTL_MS = Number(process.env.INBOX_TTL_MS || 24 * 60 * 60 * 1000); // 24h
const MAX_TOTAL_INBOX_ITEMS = Number(process.env.MAX_TOTAL_INBOX_ITEMS || 10000);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const NODE_SECRET = process.env.CIPHER_RELAY_SECRET || ''; // Opcional: HMAC para validar registro
const DEBUG_LOGS = process.env.DEBUG_LOGS === 'true';

function hashId(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 10);
}

function logSafe(msg) {
  if (DEBUG_LOGS) {
    console.log(`[CIPHER-RELAY] ${msg}`);
  }
}

function isValidCode(code) {
  return typeof code === 'string' && /^[A-Z0-9_-]{4,32}$/.test(code);
}

function isOriginAllowed(origin) {
  if (ALLOWED_ORIGINS.length === 0) return true;
  if (!origin) return false;
  return ALLOWED_ORIGINS.includes(origin);
}

function verifyRegistrationProof(code, ts, sig) {
  if (!NODE_SECRET) return true; // Si no configuraste secreto, no bloquea tu PWA actual
  if (typeof ts !== 'number' || typeof sig !== 'string') return false;
  if (Math.abs(Date.now() - ts) > 60_000) return false; // Ventana de 60s
  const expected = crypto
    .createHmac('sha256', NODE_SECRET)
    .update(`${code}:${ts}`)
    .digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Servidor HTTP mínimo sin revelar detalles internos
const server = http.createServer((req, res) => {
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end('OK\n');
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  res.end('CIPHER RELAY ACTIVO\n');
});

const wss = new WebSocket.Server({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

// Mapas en memoria:
// clients: userCode -> { ws, sessionId, connectedAt }
// offlineInbox: userCode -> Array<{ expiresAt, payload }>
const clients = new Map();
const offlineInbox = new Map();
let totalInboxItems = 0;

function purgeExpiredInbox() {
  const now = Date.now();
  for (const [code, queue] of offlineInbox.entries()) {
    const remaining = queue.filter((item) => item.expiresAt > now);
    const removed = queue.length - remaining.length;
    totalInboxItems = Math.max(0, totalInboxItems - removed);
    if (remaining.length === 0) {
      offlineInbox.delete(code);
    } else {
      offlineInbox.set(code, remaining);
    }
  }
}

function enqueueOffline(targetCode, payload) {
  purgeExpiredInbox();
  if (totalInboxItems >= MAX_TOTAL_INBOX_ITEMS) {
    return false;
  }

  let queue = offlineInbox.get(targetCode);
  if (!queue) {
    queue = [];
    offlineInbox.set(targetCode, queue);
  }

  if (queue.length >= MAX_INBOX_PER_USER) {
    queue.shift(); // Descarta el más antiguo (FIFO)
    totalInboxItems = Math.max(0, totalInboxItems - 1);
  }

  queue.push({
    expiresAt: Date.now() + INBOX_TTL_MS,
    payload,
  });
  totalInboxItems += 1;
  return true;
}

function flushOfflineInbox(targetCode, ws) {
  purgeExpiredInbox();
  const queue = offlineInbox.get(targetCode);
  if (!queue || queue.length === 0) return;

  for (const item of queue) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(item.payload);
    }
  }
  totalInboxItems = Math.max(0, totalInboxItems - queue.length);
  offlineInbox.delete(targetCode);
}

// Validación de Upgrade HTTP -> WebSocket
server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (!isOriginAllowed(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  let userCode = null;
  const sessionId = crypto.randomBytes(16).toString('hex');
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (rawMessage, isBinary) => {
    if (isBinary) {
      // Si en el futuro usas tramas binarias cifradas, rechaza o valida aquí
      ws.close(1003, 'Unsupported binary frame');
      return;
    }

    const text = rawMessage.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') > MAX_PAYLOAD_BYTES) {
      ws.close(1009, 'Payload too large');
      return;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return; // Ignora JSON inválido sin filtrar trazas
    }

    if (!data || typeof data !== 'object') return;

    // 1. Registro del nodo
    if (data.type === 'register') {
      const candidate = typeof data.code === 'string' ? data.code.trim().toUpperCase() : '';
      if (!isValidCode(candidate)) {
        ws.close(1008, 'Invalid node code');
        return;
      }

      if (!verifyRegistrationProof(candidate, data.ts, data.sig)) {
        ws.close(1008, 'Unauthorized registration');
        return;
      }

      // Evita suplantación silenciosa si ya hay otra sesión activa para ese código
      const existing = clients.get(candidate);
      if (existing && existing.ws.readyState === WebSocket.OPEN && existing.sessionId !== sessionId) {
        existing.ws.close(4001, 'Session replaced');
      }

      userCode = candidate;
      clients.set(userCode, { ws, sessionId, connectedAt: Date.now() });
      logSafe(`nodo registrado hash=${hashId(userCode)}`);

      flushOfflineInbox(userCode, ws);
      return;
    }

    // Exige registro previo antes de enrutar
    if (!userCode) {
      ws.close(1008, 'Register first');
      return;
    }

    // 2. Enrutamiento de paquetes cifrados (sin inspeccionar contenido)
    const rawTarget = typeof (data.to || data.target) === 'string'
      ? (data.to || data.target).trim().toUpperCase()
      : '';

    if (!isValidCode(rawTarget)) return;

    // Adjunta solo el remitente autenticado por la conexión (evita spoofing de `from`)
    const outgoing = JSON.stringify({
      ...data,
      from: userCode,
      to: rawTarget,
    });

    const targetEntry = clients.get(rawTarget);
    if (targetEntry && targetEntry.ws.readyState === WebSocket.OPEN) {
      targetEntry.ws.send(outgoing);
    } else {
      enqueueOffline(rawTarget, outgoing);
    }
  });

  ws.on('close', () => {
    if (userCode) {
      const current = clients.get(userCode);
      if (current && current.sessionId === sessionId) {
        clients.delete(userCode);
      }
      logSafe(`nodo desconectado hash=${hashId(userCode)}`);
    }
  });

  ws.on('error', () => {
    // Evita crashes por resets de red en móviles
  });
});

// Heartbeat cada 30s para limpiar nodos muertos
const heartbeatInterval = setInterval(() => {
  for (const [code, entry] of clients.entries()) {
    if (entry.ws.isAlive === false) {
      entry.ws.terminate();
      clients.delete(code);
      continue;
    }
    entry.ws.isAlive = false;
    entry.ws.ping();
  }
}, 30_000);

// Limpieza periódica del buzón offline cada 15 min
const purgeInterval = setInterval(purgeExpiredInbox, 15 * 60 * 1000);

server.listen(PORT, () => {
  logSafe(`escuchando en puerto ${PORT}`);
});

function shutdown() {
  clearInterval(heartbeatInterval);
  clearInterval(purgeInterval);
  wss.close(() => {
    server.close(() => process.exit(0));
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
