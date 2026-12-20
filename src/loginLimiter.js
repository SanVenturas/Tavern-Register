import { systemClock } from './clock.js';

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_LOCKOUT_TIME = 15 * 60 * 1000;

/** 正的有限数取原值，否则（NaN、0、负数、非数字）用默认值，避免配置填错变成"永不锁定" */
function positiveOr(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 登录限制器 - 防止暴力破解。管理员登录和用户登录共用。
 * 按任意字符串键计数（例如 IP、`user:<用户名>`），失败达到上限后锁定一段时间。
 */
class LoginLimiter {
    constructor(maxAttempts = DEFAULT_MAX_ATTEMPTS, lockoutTime = DEFAULT_LOCKOUT_TIME, clock = systemClock) {
        this.clock = clock;
        this.maxAttempts = positiveOr(maxAttempts, DEFAULT_MAX_ATTEMPTS);
        this.lockoutTime = positiveOr(lockoutTime, DEFAULT_LOCKOUT_TIME);
        this.attempts = new Map(); // 键 -> { count, lockUntil }
    }

    /**
     * 检查是否可以尝试登录
     * @param {string} key - 计数键（IP 或 user:<用户名>）
     * @returns {{allowed: boolean, remainingAttempts?: number, lockUntil?: Date}}
     */
    check(key) {
        const record = this.attempts.get(key);
        
        if (!record) {
            return { allowed: true, remainingAttempts: this.maxAttempts };
        }

        // 检查是否还在锁定期间
        if (record.lockUntil && record.lockUntil > this.clock.now()) {
            const lockMinutes = Math.ceil((record.lockUntil - this.clock.now()) / 60000);
            return {
                allowed: false,
                lockUntil: new Date(record.lockUntil),
                lockMinutes,
            };
        }

        // 锁定时间已过，重置
        if (record.lockUntil && record.lockUntil <= this.clock.now()) {
            this.attempts.delete(key);
            return { allowed: true, remainingAttempts: this.maxAttempts };
        }

        // 检查尝试次数
        if (record.count >= this.maxAttempts) {
            // 达到最大尝试次数，锁定
            const lockUntil = this.clock.now() + this.lockoutTime;
            record.lockUntil = lockUntil;
            const lockMinutes = Math.ceil(this.lockoutTime / 60000);
            return {
                allowed: false,
                lockUntil: new Date(lockUntil),
                lockMinutes,
            };
        }

        return {
            allowed: true,
            remainingAttempts: this.maxAttempts - record.count,
        };
    }

    /**
     * 记录失败的登录尝试
     * @param {string} key - 计数键（IP 或 user:<用户名>）
     */
    recordFailure(key) {
        const record = this.attempts.get(key) || { count: 0 };
        record.count += 1;
        record.lastAttempt = this.clock.now();
        this.attempts.set(key, record);
    }

    /**
     * 清除登录尝试记录（登录成功时调用）
     * @param {string} key - 计数键（IP 或 user:<用户名>）
     */
    clear(key) {
        this.attempts.delete(key);
    }

    /**
     * 清理过期的记录
     */
    cleanup() {
        const now = this.clock.now();
        for (const [key, record] of this.attempts.entries()) {
            if (record.lockUntil && record.lockUntil <= now) {
                // 锁定时间已过，删除记录
                this.attempts.delete(key);
            } else if (!record.lockUntil && record.lastAttempt && (now - record.lastAttempt) > this.lockoutTime * 2) {
                // 没有锁定但超过两倍锁定时间未尝试，删除记录
                this.attempts.delete(key);
            }
        }
    }
}

export default LoginLimiter;

