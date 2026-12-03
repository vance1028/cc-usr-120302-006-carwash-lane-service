import http from 'node:http';

export class DomainError extends Error {
  constructor(code, message, details, statusCode = 409) {
    super(message);
    this.code = code;
    this.details = details;
    this.statusCode = statusCode;
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError('BAD_JSON', '请求体不是合法 JSON', null, 400);
  }
}

function matchPath(pattern, pathname) {
  const want = pattern.split('/').filter(Boolean);
  const got = pathname.split('/').filter(Boolean);
  if (want.length !== got.length) return null;
  const params = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(':')) params[want[i].slice(1)] = decodeURIComponent(got[i]);
    else if (want[i] !== got[i]) return null;
  }
  return params;
}

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export function createServer(routes) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = null;
    try {
      body = await readBody(req);
    } catch (error) {
      return send(res, error.statusCode ?? 400, { error: error.code, message: error.message });
    }
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const params = matchPath(route.path, url.pathname);
      if (!params) continue;
      try {
        const result = await route.handler({ params, body, query: Object.fromEntries(url.searchParams) });
        const status = result && result.status !== undefined ? result.status : 200;
        const payload = result && result.body !== undefined ? result.body : result ?? { ok: true };
        return send(res, status, payload);
      } catch (error) {
        return send(res, error.statusCode ?? 500, {
          error: error.code ?? 'INTERNAL',
          message: error.message,
          details: error.details,
        });
      }
    }
    return send(res, 404, { error: 'NOT_FOUND', path: url.pathname });
  });
}

export function listen(server, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

export function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function parseResponse(response) {
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new DomainError(data?.error ?? `HTTP_${response.status}`, data?.message ?? `HTTP ${response.status}`, data?.details, response.status);
  }
  return data;
}

export async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return parseResponse(response);
}

export async function getJson(url) {
  return parseResponse(await fetch(url));
}
