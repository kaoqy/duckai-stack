'use strict';

/**
 * 后台密码哈希与强度校验。
 *
 * 算法：scrypt（node:crypto 内置，无额外依赖）
 *   N = 16384, r = 8, p = 1, keylen = 64, salt = 16 随机字节（每用户独立）
 *   maxmem = 64MB（128*N*r = 16MB，留出余量）
 *   存储格式：scrypt$N=16384,r=8,p=1$<salt base64>$<hash base64>
 *
 * 为什么是 scrypt 而不是 argon2/bcrypt：这两个都要原生二进制，本机（iOS Node 沙箱）
 * 与 Docker slim 镜像都不保证可用；scrypt 是 Node 内置，参数可调，强度足够。
 *
 * 强度要求（提示词 §4.1 未给具体规则，这里取可解释的最小集）：
 *   - 长度 >= 10
 *   - 至少 1 个字母 + 1 个数字
 *   - 不在常见弱口令表里（大小写不敏感）
 *   - 不能与用户名相同
 */

const crypto = require('node:crypto');

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;
const MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;
const PREFIX = 'scrypt';
const MIN_LENGTH = 10;
const MAX_LENGTH = 200;

/** 常见弱口令（小写比较）。只做最基本的一道防线，不追求全覆盖。 */
const WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password12',
  'password123',
  'password1234',
  'passw0rd',
  'p@ssw0rd',
  'p@ssword',
  'qwerty123',
  'qwertyuiop',
  '1234567890',
  '12345678901',
  '123456789012',
  '12345678910',
  '0123456789',
  'admin12345',
  'admin123456',
  'administrator',
  'administrator1',
  'letmein123',
  'welcome123',
  'welcome1234',
  'iloveyou123',
  'abcdef1234',
  'abcd123456',
  'duckai1234',
  'duckaiadmin',
  'changeme123',
  'test123456',
  'test1234567',
]);

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

function scryptSyncHash(password, salt) {
  return crypto.scryptSync(String(password), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
}

function encodeHash(salt, derived) {
  return `${PREFIX}$N=${N},r=${R},p=${P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

function parse(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 4) return null;
  if (parts[0] !== PREFIX) return null;
  const params = {};
  for (const piece of parts[1].split(',')) {
    const [key, value] = piece.split('=');
    params[key] = Number(value);
  }
  let salt;
  let hash;
  try {
    salt = Buffer.from(parts[2], 'base64');
    hash = Buffer.from(parts[3], 'base64');
  } catch (error) {
    return null;
  }
  if (!salt.length || !hash.length) return null;
  return { params, salt, hash };
}

function hashSync(password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  return encodeHash(salt, scryptSyncHash(password, salt));
}

async function hash(password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt);
  return encodeHash(salt, derived);
}

function verifySync(password, stored) {
  const parsed = parse(stored);
  if (!parsed) return false;
  let derived;
  try {
    derived = crypto.scryptSync(String(password), parsed.salt, parsed.hash.length, {
      N: parsed.params.N || N,
      r: parsed.params.r || R,
      p: parsed.params.p || P,
      maxmem: MAXMEM,
    });
  } catch (error) {
    return false;
  }
  if (derived.length !== parsed.hash.length) return false;
  return crypto.timingSafeEqual(derived, parsed.hash);
}

async function verify(password, stored) {
  const parsed = parse(stored);
  if (!parsed) return false;
  let derived;
  try {
    derived = await new Promise((resolve, reject) => {
      crypto.scrypt(
        String(password),
        parsed.salt,
        parsed.hash.length,
        {
          N: parsed.params.N || N,
          r: parsed.params.r || R,
          p: parsed.params.p || P,
          maxmem: MAXMEM,
        },
        (error, value) => (error ? reject(error) : resolve(value)),
      );
    });
  } catch (error) {
    return false;
  }
  if (derived.length !== parsed.hash.length) return false;
  return crypto.timingSafeEqual(derived, parsed.hash);
}

let dummyHash = null;

/**
 * 用户不存在时也跑一次 scrypt，避免用响应时间做用户名枚举。
 * 返回值恒为 false。
 */
async function verifyDummy(password) {
  if (!dummyHash) dummyHash = hashSync('duckai-dummy-password-0');
  await verify(password, dummyHash);
  return false;
}

function strength(password, options = {}) {
  const value = typeof password === 'string' ? password : '';
  if (!value) return { ok: false, error: '密码不能为空' };
  if (value.length < MIN_LENGTH) return { ok: false, error: `密码至少 ${MIN_LENGTH} 位` };
  if (value.length > MAX_LENGTH) return { ok: false, error: `密码最长 ${MAX_LENGTH} 位` };
  if (!/[A-Za-z]/.test(value)) return { ok: false, error: '密码必须包含字母' };
  if (!/[0-9]/.test(value)) return { ok: false, error: '密码必须包含数字' };
  if (WEAK_PASSWORDS.has(value.toLowerCase())) return { ok: false, error: '这个密码太常见了，换一个' };
  if (options.username && value.toLowerCase() === String(options.username).toLowerCase()) {
    return { ok: false, error: '密码不能与用户名相同' };
  }
  if (/^(.)\1+$/.test(value)) return { ok: false, error: '密码不能是重复字符' };
  return { ok: true };
}

module.exports = {
  hash,
  hashSync,
  verify,
  verifySync,
  verifyDummy,
  strength,
  PARAMS: { N, r: R, p: P, keylen: KEYLEN, saltBytes: SALT_BYTES },
  MIN_LENGTH,
  WEAK_PASSWORDS,
};
