const crypto = require('crypto');
const { jwtSecret } = require('../config');

const b64 = value => Buffer.from(value).toString('base64url');
const hmac = input => crypto.createHmac('sha256', jwtSecret).update(input).digest();

const sign = (payload, expiresIn = 8 * 3600) => {
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + expiresIn }));
  const input = `${header}.${body}`;
  return `${input}.${hmac(input).toString('base64url')}`;
};

// Never throws: any malformed, tampered or expired token simply yields null.
const verify = token => {
  try {
    const [header, body, signature] = String(token || '').split('.');
    if (!header || !body || !signature) return null;

    const expected = hmac(`${header}.${body}`);
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;

    const headerJson = JSON.parse(Buffer.from(header, 'base64url').toString());
    if (headerJson.alg !== 'HS256') return null;

    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload || typeof payload.exp !== 'number') return null;
    return payload.exp > Math.floor(Date.now() / 1000) ? payload : null;
  } catch (err) {
    return null;
  }
};

const cookieOptions = { httpOnly: true, secure: 'auto', sameSite: 'lax', maxAge: 8 * 3600 * 1000, path: '/' };
module.exports = { sign, verify, cookieOptions };
