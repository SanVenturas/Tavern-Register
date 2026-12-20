import { isIP } from 'node:net';

/**
 * 把"可信代理"配置的原始值转换成 Express `trust proxy` 能接受的值。
 *
 * - 未设置或空字符串：false，不信任任何转发头，只用连接的对端地址。
 * - true / false：原样作为布尔值。
 * - 非负整数：信任的反向代理层数。
 * - 其它：IP、子网或 loopback / linklocal / uniquelocal 等预设名，可用逗号分隔多个。
 *
 * @param {string | undefined} value
 * @returns {boolean | number | string}
 */
export function parseTrustProxy(value) {
    const raw = String(value ?? '').trim();
    if (!raw) {
        return false;
    }
    const lowered = raw.toLowerCase();
    if (lowered === 'true') {
        return true;
    }
    if (lowered === 'false') {
        return false;
    }
    if (/^\d+$/.test(raw)) {
        return Number.parseInt(raw, 10);
    }
    return raw;
}

/**
 * 获取请求的客户端 IP。所有需要客户端 IP 的地方都应使用这个函数。
 *
 * 只使用 Express 按 `trust proxy` 配置解析出的 `req.ip`，不自行解析转发头。
 * IPv4 映射的 IPv6 地址（::ffff:1.2.3.4）还原为 IPv4；不是合法 IP 的值一律返回 'unknown'。
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
export function getClientIp(req) {
    let ip = typeof req.ip === 'string' ? req.ip.trim() : '';
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) {
        ip = mapped[1];
    }
    return isIP(ip) ? ip : 'unknown';
}
