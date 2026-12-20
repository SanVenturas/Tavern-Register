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
 * 判断存储的值是否为本模块生成的哈希（否则是旧数据里的明文密码）。
 */
export function isPasswordHash(stored) {
    return typeof stored === 'string' && stored.startsWith(`${HASH_PREFIX}$`);
}

/**
 * 校验密码：用 scrypt 重新计算后常数时间比较。存储值不是本模块生成的哈希时一律不通过
 * （旧数据里的明文密码在启动时由 DataStore.hashPlaintextPasswords 迁移）。
 *
 * @returns {boolean}
 */
export function verifyPassword(password, stored) {
    if (typeof password !== 'string' || !password || !isPasswordHash(stored)) {
        return false;
    }

    const [, saltBase64, hashBase64] = stored.split('$');
    if (!saltBase64 || !hashBase64) {
        return false;
    }
    const expected = Buffer.from(hashBase64, 'base64');
    if (expected.length !== KEY_LENGTH) {
        return false;
    }
    const actual = crypto.scryptSync(password, Buffer.from(saltBase64, 'base64'), KEY_LENGTH);
    return crypto.timingSafeEqual(actual, expected);
}
