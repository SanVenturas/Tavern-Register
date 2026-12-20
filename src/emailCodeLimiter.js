import { systemClock } from './clock.js';

const WINDOW_MS = 60 * 60 * 1000; // 1 小时滑动窗口

/**
 * 发送邮箱验证码的频率限制：按 IP 每小时限次，并设全站每小时总上限。
 * 与 EmailService 里"同一邮箱 60 秒冷却"叠加使用。
 */
export class EmailCodeLimiter {
    /**
     * @param {object} options
     * @param {number} options.perIpLimit 每个 IP 每小时最多发送次数
     * @param {number} options.globalLimit 全站每小时最多发送次数
     * @param {{ now: () => number }} [options.clock]
     */
    constructor({ perIpLimit, globalLimit, clock = systemClock }) {
        this.perIpLimit = perIpLimit;
        this.globalLimit = globalLimit;
        this.clock = clock;
        /** @type {Map<string, number[]>} IP -> 窗口内的发送时间 */
        this.byIp = new Map();
        /** @type {number[]} 全站窗口内的发送时间 */
        this.global = [];
    }

    /**
     * 检查并占用一次发送额度。允许时立即计数（避免并发请求在发送期间越过上限），
     * 发送失败时用返回的 release() 归还额度。
     *
     * @param {string} ip
     * @returns {{ allowed: true, release: () => void } | { allowed: false, scope: 'ip' | 'global', retryAfterMs: number }}
     */
    acquire(ip) {
        const now = this.clock.now();
        this.global = this.prune(this.global, now);
        const ipTimes = this.prune(this.byIp.get(ip) ?? [], now);

        if (ipTimes.length >= this.perIpLimit) {
            this.byIp.set(ip, ipTimes);
            return { allowed: false, scope: 'ip', retryAfterMs: ipTimes[0] + WINDOW_MS - now };
        }
        if (this.global.length >= this.globalLimit) {
            this.storeIp(ip, ipTimes);
            return { allowed: false, scope: 'global', retryAfterMs: this.global[0] + WINDOW_MS - now };
        }

        ipTimes.push(now);
        this.global.push(now);
        this.byIp.set(ip, ipTimes);

        let released = false;
        return {
            allowed: true,
            release: () => {
                if (released) {
                    return;
                }
                released = true;
                removeOne(this.global, now);
                const times = this.byIp.get(ip);
                if (times) {
                    removeOne(times, now);
                    this.storeIp(ip, times);
                }
            },
        };
    }

    /** 清理窗口外的记录（由定时任务调用） */
    cleanup() {
        const now = this.clock.now();
        this.global = this.prune(this.global, now);
        for (const [ip, times] of this.byIp) {
            this.storeIp(ip, this.prune(times, now));
        }
    }

    prune(times, now) {
        return times.filter(t => now - t < WINDOW_MS);
    }

    storeIp(ip, times) {
        if (times.length) {
            this.byIp.set(ip, times);
        } else {
            this.byIp.delete(ip);
        }
    }
}

function removeOne(times, value) {
    const index = times.indexOf(value);
    if (index !== -1) {
        times.splice(index, 1);
    }
}
