const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// PINs and SMS codes are stored as salted hashes, never as readable text.
async function hashSecret(value) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(value), salt, 32);
  return `s1$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifySecret(value, stored) {
  const [version, saltHex, keyHex] = String(stored || '').split('$');
  if (version !== 's1' || !saltHex || !keyHex) {
    await scrypt(String(value), 'no-such-account', 32); // same time taken as a real check
    return false;
  }
  const key = await scrypt(String(value), Buffer.from(saltHex, 'hex'), 32);
  return safeEqual(key.toString('hex'), keyHex);
}

function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.ip || 'unknown');
}

// Small in-memory limiter. It resets on restart; the per-driver PIN lock lives in the database.
function createLimiter(max, windowMs) {
  const hits = new Map();
  const current = (key) => {
    const h = hits.get(key);
    if (h && h.until > Date.now()) return h;
    hits.delete(key);
    return null;
  };
  return {
    blocked: (key) => (current(key)?.count || 0) >= max,
    hit(key) {
      if (hits.size > 5000) for (const k of [...hits.keys()]) current(k);
      const h = current(key) || { count: 0, until: Date.now() + windowMs };
      h.count += 1;
      hits.set(key, h);
    },
  };
}

module.exports = { safeEqual, hashSecret, verifySecret, clientIp, createLimiter };
