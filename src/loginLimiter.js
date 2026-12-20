import { systemClock } from './clock.js';

/**
 * 登录限制器 - 防止暴力破解。管理员登录和用户登录共用。
 * 按任意字符串键计数（例如 IP、`user:<用户名>`），失败达到上限后锁定一段时间。
 */
class LoginLimiter {
    /**
     * @param {number} maxAttempts 失败次数上限（正整数，由配置校验）
     * @param {number} lockoutTime 锁定时长（毫秒，正数，由配置校验）
     * @param {{ now: () => number }} [clock]
     */
    constructor(maxAttempts, lockoutTime, clock = systemClock) {
        this.clock = clock;
        this.maxAttempts = maxAttempts;
        this.lockoutTime = lockoutTime;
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

