import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const SESSION_SECONDS = 8 * 60 * 60;
const cookieName = 'orbit_session';
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function createAccess({ production, origin, token }) {
  if (production && (!origin || Buffer.byteLength(token || '') < 24)) {
    throw new Error('Production requires ORBIT_ORIGIN and an ORBIT_ACCESS_TOKEN of at least 24 bytes.');
  }

  const configuredOrigin = origin ? new URL(origin) : null;
  if (configuredOrigin && (
    configuredOrigin.origin !== origin ||
    !['http:', 'https:'].includes(configuredOrigin.protocol) ||
    (production && configuredOrigin.protocol === 'http:' &&
      !loopback.has(configuredOrigin.hostname))
  )) throw new Error('ORBIT_ORIGIN must be an exact HTTPS origin or an HTTP loopback origin.');

  const sign = (value) => createHmac('sha256', token).update(value).digest('base64url');
  const equal = (a, b) => {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  const sameOrigin = (request) => {
    try {
      const observed = new URL(request.headers.origin);
      if (observed.origin !== request.headers.origin) return false;
      return origin ? observed.origin === origin :
        observed.protocol === 'http:' && loopback.has(observed.hostname) && observed.host === request.headers.host;
    } catch {
      return false;
    }
  };

  function principal(request) {
    if (!production) return 'local-development';
    const cookie = (request.headers.cookie || '').split(/;\s*/).find((pair) => pair.startsWith(cookieName + '='));
    const value = cookie?.slice(cookieName.length + 1) || '';
    const [id, expiry, signature, extra] = value.split('.');
    if (!id || !expiry || !signature || extra !== undefined || Number(expiry) <= Date.now()) return null;
    return equal(signature, sign(id + '.' + expiry)) ? id : null;
  }

  let attempts = 0;
  let retryAfter = 0;
  function login(request, response) {
    if (!sameOrigin(request)) return response.sendStatus(403);
    if (Date.now() > retryAfter) {
      retryAfter = Date.now() + 60_000;
      attempts = 0;
    }
    const candidate = typeof request.body?.token === 'string' ? request.body.token : '';
    if (!equal(sign(candidate), sign(token))) {
      attempts += 1;
      if (attempts > 12) return response.set('Retry-After', '60').sendStatus(429);
      return response.status(401).type('html').send(loginPage('Check your access token and try again.'));
    }
    const payload = randomUUID() + '.' + (Date.now() + SESSION_SECONDS * 1000);
    response.cookie(cookieName, payload + '.' + sign(payload), {
      httpOnly: true,
      secure: configuredOrigin.protocol === 'https:',
      sameSite: 'strict',
      maxAge: SESSION_SECONDS * 1000,
      path: '/',
    });
    return response.redirect(303, '/');
  }
  return { principal, sameOrigin, login };
}

export function loginPage(message = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in to Orbit</title>
<style>
*{box-sizing:border-box}body{min-height:100dvh;margin:0;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at top,#231d43,#0a0b15 66%);color:#eeeafc;font:16px system-ui}
main{width:min(100%,400px);padding:32px;border:1px solid #413759;border-radius:20px;background:#141323}
h1{margin:0 0 24px;font-size:26px}label{display:block;margin-bottom:8px}input,button{font:inherit;width:100%;border-radius:9px;padding:11px 12px}
input{border:1px solid #524769;background:#0b0c16;color:inherit}button{margin-top:14px;border:0;background:#a28bff;color:#11101d;font-weight:650;cursor:pointer}p{color:#f9a9b4}
</style></head><body><main><h1>Sign in to Orbit</h1>
<form action="/login" method="post"><label for="token">Access token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required>
<button type="submit">Open Orbit</button>${message ? '<p role="alert">' + message + '</p>' : ''}</form></main></body></html>`;
}
