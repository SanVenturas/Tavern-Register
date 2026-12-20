import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrustProxy } from './clientIp.js';

const DEFAULT_DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../data');
const DEFAULT_SESSION_SECRET = 'tavern-register-secret-change-in-production';

/**
 * 解析布尔值环境变量
 * @param {string|undefined} value
 * @returns {boolean}
 */
function parseBoolean(value) {
    if (!value) {
        return false;
    }
    const normalized = String(value).trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

/**
 * 解析正数配置；缺省或无效（非数字、<= 0）时回退到默认值
 * @param {string|undefined} value
 * @param {number} fallback
 */
function parsePositiveNumber(value, fallback) {
    if (value === undefined || String(value).trim() === '') {
        return fallback;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// OAuth 配置是可选的
const OPTIONAL_OAUTH_ENV = [
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'LINUXDO_CLIENT_ID',
    'LINUXDO_CLIENT_SECRET',
    'LINUXDO_AUTH_URL',
    'LINUXDO_TOKEN_URL',
    'LINUXDO_USERINFO_URL',
];

/**
 * 从环境变量构建配置。传入 env 而不是直接读取 process.env，便于测试构造配置。
 * @param {Record<string, string | undefined>} [env]
 */
export function loadConfig(env = process.env) {
    // 端口配置（仍然必填且需要合法）
    const port = Number.parseInt(env.PORT ?? '3070', 10);

    if (!Number.isFinite(port) || port <= 0) {
        throw new Error('PORT 必须是大于 0 的数字');
    }

    const baseUrlEnv = env.SILLYTAVERN_BASE_URL ?? '';
    const adminHandleEnv = env.SILLYTAVERN_ADMIN_HANDLE ?? '';
    const adminPasswordEnv = env.SILLYTAVERN_ADMIN_PASSWORD ?? '';

    // 兼容旧版本：如果配置了 SILLYTAVERN_BASE_URL，则继续解析；否则改为可选
    let baseUrl;
    const rawBaseUrl = baseUrlEnv.trim();
    if (rawBaseUrl) {
        let parsedBaseUrl;
        try {
            parsedBaseUrl = new URL(rawBaseUrl);
        } catch {
            throw new Error('SILLYTAVERN_BASE_URL 必须是包含协议的完整网址，例如 https://example.com:8000');
        }
        baseUrl = parsedBaseUrl.toString().replace(/\/$/, '');
    } else {
        // 未配置时，仅用于 OAuth 默认回调地址；不再强制要求全局 SillyTavern 服务器
        baseUrl = `http://localhost:${port}`;
    }

    const listenHostEnv = env.LISTEN_HOST ?? env.HOST ?? '0.0.0.0';
    const listenHost = listenHostEnv.trim() || '0.0.0.0';

    // 收集 OAuth 配置
    const oauthConfig = {};
    for (const key of OPTIONAL_OAUTH_ENV) {
        const value = env[key];
        if (value && value.trim()) {
            oauthConfig[key] = value.trim();
        }
    }

    // 收集 OAuth 启用状态
    const oauthEnabled = {
        github: parseBoolean(env.ENABLE_GITHUB_OAUTH),
        discord: parseBoolean(env.ENABLE_DISCORD_OAUTH),
        linuxdo: parseBoolean(env.ENABLE_LINUXDO_OAUTH),
    };

    // 获取基础 URL（用于 OAuth 回调）
    const baseRegisterUrl = env.REGISTER_BASE_URL || `http://localhost:${port}`;

    const nodeEnv = env.NODE_ENV || '';

    const dataDir = env.DATA_DIR && env.DATA_DIR.trim() ? path.resolve(env.DATA_DIR.trim()) : DEFAULT_DATA_DIR;

    return {
        port,
        // 数据目录：可通过 DATA_DIR 配置，默认仍为项目根目录下的 data/
        dataDir,
        nodeEnv,
        sessionSecret: env.SESSION_SECRET || DEFAULT_SESSION_SECRET,
        usingDefaultSessionSecret: !env.SESSION_SECRET || env.SESSION_SECRET === DEFAULT_SESSION_SECRET,
        cookieSecure: nodeEnv === 'production' || env.FORCE_HTTPS === 'true',
        host: listenHost,
        baseUrl,
        baseRegisterUrl,
        adminHandle: adminHandleEnv.trim(),
        adminPassword: adminPasswordEnv,
        adminPanelPassword: env.ADMIN_PANEL_PASSWORD || 'admin123',
        requireInviteCode: parseBoolean(env.REQUIRE_INVITE_CODE),
        adminLoginPath: env.ADMIN_LOGIN_PATH || '/admin/login',
        adminPanelPath: env.ADMIN_PANEL_PATH || '/admin',
        maxLoginAttempts: parseInt(env.MAX_LOGIN_ATTEMPTS || '5', 10),
        loginLockoutTime: parseInt(env.LOGIN_LOCKOUT_TIME || '15', 10) * 60 * 1000, // 转换为毫秒
        oauthEnabled,
        // 邮箱验证配置
        requireEmailVerification: parseBoolean(env.REQUIRE_EMAIL_VERIFICATION),
        smtpHost: env.SMTP_HOST || '',
        smtpPort: parseInt(env.SMTP_PORT || '465', 10),
        smtpSecure: env.SMTP_SECURE !== 'false', // 默认为 true
        smtpUser: env.SMTP_USER || '',
        smtpPass: env.SMTP_PASS || '',
        smtpFrom: env.SMTP_FROM || '',
        siteName: env.SITE_NAME || 'TavernRegister',
        // 备份上传的暂存目录（处理结束后文件即被删除）
        backupUploadDir: path.join(dataDir, 'uploads'),
        // 备份恢复上限
        backupMaxUploadBytes: Math.floor(parsePositiveNumber(env.BACKUP_MAX_UPLOAD_MB, 200) * 1024 * 1024),
        backupMaxEntries: Math.floor(parsePositiveNumber(env.BACKUP_MAX_ENTRIES, 20000)),
        backupMaxUncompressedBytes: Math.floor(parsePositiveNumber(env.BACKUP_MAX_UNCOMPRESSED_MB, 2048) * 1024 * 1024),
        // IP 限制配置
        enableIpLimit: parseBoolean(env.ENABLE_IP_LIMIT),
        // 可信代理：直接交给 Express 的 trust proxy，默认不信任任何转发头
        trustProxy: parseTrustProxy(env.TRUSTED_PROXY),
        ...oauthConfig,
    };
}
