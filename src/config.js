import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrustProxy } from './clientIp.js';

const DEFAULT_DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../data');
// 旧版本的默认管理员密码，已公开，不允许使用
const DEFAULT_ADMIN_PANEL_PASSWORD = 'admin123';
// 曾经公开过的会话密钥：代码里的旧默认值，以及 .env.example / README 里的旧示例值
const KNOWN_INSECURE_SESSION_SECRETS = new Set([
    'tavern-register-secret-change-in-production',
    '1c3561585f573c24596d81af7dbc1c2a6e085378b9eb4a3fb4bdbd096dacf7b6',
]);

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
 * 解析正整数环境变量；未设置或无效时返回默认值
 * @param {string|undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function parsePositiveInt(value, fallback) {
    const raw = String(value ?? '').trim();
    if (!/^\d+$/.test(raw)) {
        return fallback;
    }
    const parsed = Number.parseInt(raw, 10);
    return parsed > 0 ? parsed : fallback;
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

const SESSION_SECRET_HINT = '请在 .env 中把 SESSION_SECRET 设置为一个随机长字符串，'
    + '可用命令生成：node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';

/**
 * 启动安全检查：配置不安全时抛错，错误信息说明要设置哪个环境变量。
 * @param {ReturnType<typeof loadConfig>} config
 */
export function assertSecureConfig(config) {
    const adminPassword = (config.adminPanelPassword ?? '').trim();
    if (!adminPassword) {
        throw new Error('未设置管理员密码。请在 .env 中设置 ADMIN_PANEL_PASSWORD 为一个强密码。');
    }
    if (adminPassword === DEFAULT_ADMIN_PANEL_PASSWORD) {
        throw new Error(`管理员密码仍是公开的默认值 ${DEFAULT_ADMIN_PANEL_PASSWORD}。请在 .env 中把 ADMIN_PANEL_PASSWORD 改为一个强密码。`);
    }
    const sessionSecret = (config.sessionSecret ?? '').trim();
    if (!sessionSecret) {
        throw new Error(`未设置会话密钥。${SESSION_SECRET_HINT}`);
    }
    if (KNOWN_INSECURE_SESSION_SECRETS.has(sessionSecret)) {
        throw new Error(`会话密钥仍是公开的默认值或示例值。${SESSION_SECRET_HINT}`);
    }
}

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
        sessionSecret: env.SESSION_SECRET || '',
        cookieSecure: nodeEnv === 'production' || env.FORCE_HTTPS === 'true',
        host: listenHost,
        baseUrl,
        baseRegisterUrl,
        adminHandle: adminHandleEnv.trim(),
        adminPassword: adminPasswordEnv,
        adminPanelPassword: env.ADMIN_PANEL_PASSWORD || '',
        requireInviteCode: parseBoolean(env.REQUIRE_INVITE_CODE),
        adminLoginPath: env.ADMIN_LOGIN_PATH || '/admin/login',
        adminPanelPath: env.ADMIN_PANEL_PATH || '/admin',
        // 登录限制：填错（非正整数）时回退到默认值，避免变成"永不锁定"
        maxLoginAttempts: parsePositiveInt(env.MAX_LOGIN_ATTEMPTS, 5),
        loginLockoutTime: parsePositiveInt(env.LOGIN_LOCKOUT_TIME, 15) * 60 * 1000, // 转换为毫秒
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
        // 发送验证码的频率限制（每小时），配置无效时回退到默认值
        emailCodeIpHourlyLimit: parsePositiveInt(env.EMAIL_CODE_IP_HOURLY_LIMIT, 5),
        emailCodeGlobalHourlyLimit: parsePositiveInt(env.EMAIL_CODE_GLOBAL_HOURLY_LIMIT, 100),
        // 备份上传的暂存目录（处理结束后文件即被删除）
        backupUploadDir: path.join(dataDir, 'uploads'),
        // 备份恢复上限
        backupMaxUploadBytes: parsePositiveInt(env.BACKUP_MAX_UPLOAD_MB, 200) * 1024 * 1024,
        backupMaxEntries: parsePositiveInt(env.BACKUP_MAX_ENTRIES, 20000),
        backupMaxUncompressedBytes: parsePositiveInt(env.BACKUP_MAX_UNCOMPRESSED_MB, 2048) * 1024 * 1024,
        // IP 限制配置
        enableIpLimit: parseBoolean(env.ENABLE_IP_LIMIT),
        // 可信代理：直接交给 Express 的 trust proxy，默认不信任任何转发头
        trustProxy: parseTrustProxy(env.TRUSTED_PROXY),
        ...oauthConfig,
    };
}
