// When the SPA is served from a different origin than the API (e.g. Vercel
// frontend + Render backend), set VITE_API_BASE at build time to the API's
// origin, e.g. https://receivables-api.onrender.com
const API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/$/, '');
const CROSS_ORIGIN = API_BASE !== '';

async function handle(res) {
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const msg = (json && json.error) || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return json;
}

async function request(method, url, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(API_BASE + url, { method, headers, body: payload, credentials: CROSS_ORIGIN ? 'include' : 'same-origin' });
  return handle(res);
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body) => request('POST', url, body),
  patch: (url, body) => request('PATCH', url, body),
  put: (url, body) => request('PUT', url, body),
};

export function downloadUrl(path) {
  return API_BASE + path; // credentials ride along when cross-origin
}