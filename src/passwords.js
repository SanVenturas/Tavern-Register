import crypto from 'node:crypto';

const HASH_PREFIX = 'scrypt';
const KEY_LENGTH = 64;
const SALT_BYTES = 16;

/**
 * 生成高强度随机密码（18 个随机字节，base64url 编码后 24 个字符）。
 */
export function generatePassword() {
    return crypto.randomBytes(18).toString('base64url');
}

/**
 * 用 scrypt 加随机盐生成密码哈希，格式为 `scrypt$<盐>$<哈希>`（均为 base64）。
 * 用同步版本：数据存储的读-改-写是同步的，调用方不需要在检查和写入之间插入 await。
 */
export function hashPassword(password) {
    const salt = crypto.randomBytes(SALT_BYTES);
    const hash = crypto.scryptSync(String(password), salt, KEY_LENGTH);
    return `${HASH_PREFIX}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/**
 * 判断存储的值是否为本模块生成的哈希（否则视为旧数据里的明文密码）。
 */
export function isPasswordHash(stored) {
    return typeof stored === 'string' && stored.startsWith(`${HASH_PREFIX}$`);
}

/**
 * 常数时间比较两个字符串。先各自做 SHA-256，长度不同也不会提前返回。
 */
function safeEqualStrings(a, b) {
    const digestA = crypto.createHash('sha256').update(String(a)).digest();
    const digestB = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * 校验密码。
 * - 存储值为哈希：用 scrypt 重新计算后常数时间比较。
 * - 存储值为旧数据的明文：常数时间比较，并通过 needsRehash 提示调用方迁移成哈希。
 *
 * @returns {{ valid: boolean, needsRehash: boolean }}
 */
export function verifyPassword(password, stored) {
    if (typeof password !== 'string' || !password || typeof stored !== 'string' || !stored) {
        return { valid: false, needsRehash: false };
    }

    if (!isPasswordHash(stored)) {
        return { valid: safeEqualStrings(password, stored), needsRehash: true };
    }

    const [, saltBase64, hashBase64] = stored.split('$');
    if (!saltBase64 || !hashBase64) {
        return { valid: false, needsRehash: false };
    }
    const expected = Buffer.from(hashBase64, 'base64');
    if (expected.length !== KEY_LENGTH) {
        return { valid: false, needsRehash: false };
    }
    const actual = crypto.scryptSync(password, Buffer.from(saltBase64, 'base64'), KEY_LENGTH);
    return { valid: crypto.timingSafeEqual(actual, expected), needsRehash: false };
}
