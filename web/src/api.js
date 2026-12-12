function apiOrigin() {
  const configured = import.meta.env.VITE_API_URL?.trim();
  if (!configured) return window.location.origin;

  try {
    const url = new URL(configured);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const transport = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
    if (transport && !url.hostname.includes('*') && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) {
      return url.origin;
    }
  } catch {
    // An invalid deployment URL is surfaced in the application.
  }
  return null;
}

export const enginePending = import.meta.env.VITE_ENGINE_PENDING === '1'
  && !import.meta.env.VITE_API_URL && !import.meta.env.VITE_WS_URL;

const origin = enginePending ? null : apiOrigin();
const expectedSocket = origin ? new URL('/ws', origin).href.replace(/^http/, 'ws') : null;
const configuredSocket = import.meta.env.VITE_WS_URL?.trim();
export const websocketURL = !configuredSocket || configuredSocket === expectedSocket ? expectedSocket : null;
export const apiConfigError = enginePending ? null : !origin ? 'VITE_API_URL must be an HTTPS origin or an HTTP loopback origin.'
  : !websocketURL ? 'VITE_WS_URL must use the same host and port as VITE_API_URL and end at /ws.' : null;

const ENGINE_STARTUP_TIMEOUT = 75_000;
const ENGINE_STARTUP_RETRY_DELAY = 3_000;
const ENGINE_STARTUP_STATUSES = new Set([502, 503, 504]);

class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request(path, { signal, token, json, method = 'GET', accept = 'application/json', timeout = 15_000 } = {}) {
  if (enginePending) throw new ApiError('The browser engine is not connected.');
  if (apiConfigError) throw new ApiError(apiConfigError);

  const headers = { Accept: accept };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json) headers['Content-Type'] = 'application/json';
  const deadline = AbortSignal.timeout(timeout);

  try {
    return await fetch(new URL(path, origin), {
      method,
      headers,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      body: json ? JSON.stringify(json) : undefined,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (deadline.aborted) throw new ApiError('The request to the browser engine timed out.');
    throw new ApiError('Orbit could not reach the browser engine. Check its API URL and allowed frontend origin.');
  }
}

async function parseJson(response) {
  try {
    const data = await response.json();
    if (data && typeof data === 'object') return data;
  } catch {
    // A static frontend or a proxy can return HTML for a missing API route.
  }
  throw new ApiError('Orbit received an invalid response from the browser engine.');
}

function waitForStartupRetry(signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ENGINE_STARTUP_RETRY_DELAY);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function getApiConfig({ signal } = {}) {
  if (enginePending) throw new ApiError('The browser engine is not connected.');
  if (apiConfigError) throw new ApiError(apiConfigError);

  const deadline = AbortSignal.timeout(ENGINE_STARTUP_TIMEOUT);
  const startupSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    while (true) {
      startupSignal.throwIfAborted();
      let response;
      try {
        response = await request('/api/config', { signal: startupSignal, timeout: ENGINE_STARTUP_TIMEOUT });
      } catch (error) {
        startupSignal.throwIfAborted();
        if (!(error instanceof ApiError) || !navigator.onLine) throw error;
      }

      // A sleeping host can send an HTML wait page while the engine starts.
      const waitingPage = response?.ok && response.headers.get('content-type')?.startsWith('text/html');
      if (response?.ok && !waitingPage) {
        const config = await parseJson(response);
        startupSignal.throwIfAborted();
        if (typeof config.authRequired !== 'boolean') throw new ApiError('The browser engine configuration is incomplete.');
        return config;
      }
      void response?.body?.cancel().catch(() => {});
      if (response && !waitingPage && !ENGINE_STARTUP_STATUSES.has(response.status)) {
        throw new ApiError('Orbit could not load the browser engine configuration.', response.status);
      }
      await waitForStartupRetry(startupSignal);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new ApiError('The browser engine did not finish starting. Try again shortly.');
    throw error;
  }
}

export async function loginApi(secret, { signal } = {}) {
  const response = await request('/api/login', { method: 'POST', json: { token: secret }, signal });
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403 ? 'Check your access token and try again.'
      : response.status === 429 ? 'Too many sign-in attempts. Try again later.'
      : 'Orbit could not sign in to the browser engine.';
    throw new ApiError(message, response.status);
  }
  const session = await parseJson(response);
  if (typeof session.token !== 'string' || !session.token) throw new ApiError('The browser engine did not issue a session.');
  return session;
}

export async function getWsTicket(token, { signal } = {}) {
  const response = await request('/api/session-ticket', { method: 'POST', token, signal });
  if (!response.ok) throw new ApiError('Orbit could not start the browser session.', response.status);
  const data = await parseJson(response);
  if (typeof data.ticket !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(data.ticket)) {
    throw new ApiError('The browser engine did not issue a connection ticket.');
  }
  return data;
}

export async function downloadFile(entry, token, { signal } = {}) {
  if (!entry || typeof entry.url !== 'string' || !/^\/api\/downloads\/[A-Za-z0-9-]+$/.test(entry.url)) {
    throw new ApiError('This download link is invalid.');
  }
  const response = await request(entry.url, { token, signal, accept: 'application/octet-stream', timeout: 90_000 });
  if (!response.ok) {
    const message = response.status === 404 ? 'This download has expired or been removed.'
      : 'Orbit could not download this file.';
    throw new ApiError(message, response.status);
  }
  const data = await response.blob();
  signal?.throwIfAborted();
  const url = URL.createObjectURL(data);
  const link = Object.assign(document.createElement('a'), { href: url, download: entry.name || 'download' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
