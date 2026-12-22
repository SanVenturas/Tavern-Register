import express from 'express';
import helmet from 'helmet';
import session from 'express-session';
import multer from 'multer';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    createSillyTavernClient as defaultCreateSillyTavernClient,
    normalizeHandle,
} from './sillyTavernClient.js';
import { OAuthService } from './oauthService.js';
import { renderOAuthErrorPage } from './oauthErrorPage.js';
import { isOAuthUser, OAUTH_PROVIDER_NAMES, oauthProviderOf } from './oauthIdentity.js';
import { DataStore } from './dataStore.js';
import { InviteCodeService } from './inviteCodeService.js';
import { requireAdminAuth, verifyAdminPassword } from './adminAuth.js';
import LoginLimiter from './loginLimiter.js';
import { EmailService } from './emailService.js';
import { systemClock } from './clock.js';
import { verifyPassword } from './passwords.js';
import { assertSecureConfig } from './config.js';
import { getClientIp } from './clientIp.js';
import { EmailCodeLimiter } from './emailCodeLimiter.js';
import { createAccountSession, refreshAccountSession } from './accountSession.js';
import { createRegistration, EMAIL_PATTERN, EntryOutcome, FailureReason } from './registration.js';
import { AccountStatus, isProvisioned } from './accountStatus.js';
import { BackupRejectedError, restoreUserBackup } from './backupRestore.js';

/** 注册 module 的业务失败原因对应的 HTTP 状态码 */
const REGISTRATION_FAILURE_STATUS = {
    [FailureReason.INVALID_INPUT]: 400,
    [FailureReason.NO_OPEN_SERVER]: 503,
    [FailureReason.IP_LIMIT_REACHED]: 403,
    [FailureReason.HANDLE_TAKEN]: 409,
    [FailureReason.INVALID_INVITE_CODE]: 400,
    [FailureReason.INVALID_EMAIL]: 400,
    [FailureReason.EMAIL_TAKEN]: 409,
    [FailureReason.WRONG_EMAIL_CODE]: 400,
    [FailureReason.INVITE_CODE_CONSUME_FAILED]: 400,
    // ---- 第三方身份 ----
    [FailureReason.CREDENTIALS_SUBMISSION_EXPIRED]: 400,
    // ---- 选服 ----
    [FailureReason.ALREADY_PROVISIONED]: 400,
    [FailureReason.SERVER_UNAVAILABLE]: 404,
    [FailureReason.SERVER_REGISTRATION_PAUSED]: 403,
    [FailureReason.NEEDS_PASSWORD]: 409,
    [FailureReason.NEEDS_OAUTH]: 409,
    [FailureReason.SERVER_REGISTER_FAILED]: 502,
};

/** 部分 reason 在 JSON 响应里额外带的字段，供前端分支处理 */
const REGISTRATION_FAILURE_FIELDS = {
    [FailureReason.NEEDS_PASSWORD]: { needsPassword: true },
    [FailureReason.NEEDS_OAUTH]: { needsOAuth: true },
};

/** OAuth 回调建档失败时的 HTML 错误页：标题和返回链接按 reason 选，正文是失败提示 */
const OAUTH_CALLBACK_FAILURE_PAGE = {
    [FailureReason.NO_OPEN_SERVER]: { title: '暂无可用服务器', heading: '暂无可用服务器', backUrl: '/', backText: '返回首页' },
    [FailureReason.IP_LIMIT_REACHED]: { title: '注册限制', heading: '注册受限', backUrl: '/login', backText: '返回登录' },
    default: { title: '注册失败', heading: '注册失败', backUrl: '/', backText: '返回首页' },
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function getDirectorySize(targetPath) {
    try {
        const stat = await fsPromises.stat(targetPath);
        if (!stat.isDirectory()) {
            return stat.size;
        }

        const entries = await fsPromises.readdir(targetPath, { withFileTypes: true });
        let total = 0;
        for (const entry of entries) {
            const entryPath = path.join(targetPath, entry.name);
            if (entry.isDirectory()) {
                total += await getDirectorySize(entryPath);
            } else if (entry.isFile()) {
                const fileStat = await fsPromises.stat(entryPath);
                total += fileStat.size;
            }
        }
        return total;
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return 0;
        }
        throw error;
    }
}

function resolveStorageLimitBytes(value, unit) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return null;
    }

    const normalizedUnit = String(unit ?? 'mb').toLowerCase();
    const multiplier = normalizedUnit === 'gb' ? 1024 ** 3 : 1024 ** 2;
    return Math.round(numeric * multiplier);
}

/**
 * 第三方身份进入后把会话切换到这个账号。注册 module 带回了新生成的密码时暂存它，由选服页展示一次：
 * 回调是重定向，补交凭证时的“已有账号”也不在响应里返回密码，没有别的途径交给用户。
 */
function switchToEnteredAccount(accountSession, { account, password }) {
    accountSession.switchAccount(account.handle);
    if (password) {
        accountSession.stashPassword(account.handle, password, { showOnSelectServer: true });
    }
}

/** 当前账号和页面显示的不一致时的提示 */
const ACCOUNT_CHANGED_MESSAGE = '登录的账号已经变了，请刷新页面';

/**
 * 请求是不是为当前账号发的：页面要带上它显示的用户名。
 * 用户在另一个标签页换了账号后，原来的页面还停在上一个账号，不核对就会操作到别人的账号。
 */
function isForCurrentAccount(req) {
    return req.body?.handle === req.accountSession.currentAccount();
}

function appendLog(message) {
    console.log(message.trim());
}

function formatLogLine(level, context) {
    const timestamp = new Date().toISOString();
    return `[${timestamp}] [${level}] ${JSON.stringify(context)}\n`;
}

/**
 * 创建装配好的 Express 应用。被导入或调用时都不会监听端口、不会启动定时任务。
 *
 * @param {object} options
 * @param {ReturnType<import('./config.js').loadConfig>} options.config 配置
 * @param {{ now: () => number }} [options.clock] 当前时间来源（毫秒），用于限流和过期判断
 * @param {(server: { url: string, admin_username: string, admin_password: string }) => any} [options.createSillyTavernClient]
 *   SillyTavern 客户端工厂：给定服务器记录，返回客户端
 * @param {any} [options.oauthService] OAuth 服务：授权地址、换取令牌、获取用户信息
 * @param {any} [options.emailService] 邮件服务
 * @returns {import('express').Express} 应用；定时任务位于 app.locals.maintenance
 */
export function createApp({
    config,
    clock = systemClock,
    createSillyTavernClient = defaultCreateSillyTavernClient,
    oauthService = new OAuthService(config),
    emailService = new EmailService(config, clock),
}) {
    if (!config) {
        throw new Error('createApp 需要 config 参数（使用 loadConfig 构建）');
    }
    assertSecureConfig(config);
    const dataStore = new DataStore(config.dataDir, clock);
    const migratedPasswords = dataStore.hashPlaintextPasswords();
    if (migratedPasswords) {
        console.info(`[数据迁移] 已把 ${migratedPasswords} 个用户的明文密码改存为哈希`);
    }
    const inviteCodeService = new InviteCodeService(dataStore);

    const registration = createRegistration({
        dataStore,
        inviteCodeService,
        emailService,
        createSillyTavernClient,
        clock,
        config,
    });

    /** 注册 module 的业务失败映射成 JSON 响应，状态码按 reason 查表 */
    function sendRegistrationFailure(res, failure) {
        res.status(REGISTRATION_FAILURE_STATUS[failure.reason] ?? 500).json({
            success: false,
            ...REGISTRATION_FAILURE_FIELDS[failure.reason],
            message: failure.message,
        });
    }

    /** OAuth 回调里注册 module 的业务失败映射成 HTML 错误页，状态码同样按 reason 查表 */
    function sendOAuthCallbackFailure(res, failure) {
        const page = OAUTH_CALLBACK_FAILURE_PAGE[failure.reason] ?? OAUTH_CALLBACK_FAILURE_PAGE.default;
        res.status(REGISTRATION_FAILURE_STATUS[failure.reason] ?? 500)
            .send(renderOAuthErrorPage({ ...page, message: `${failure.message}。` }));
    }

    const adminLoginLimiter = new LoginLimiter(config.maxLoginAttempts, config.loginLockoutTime, clock);
    // 用户登录：键为 ip:<IP> 和 user:<用户名>，两者任一达到上限都会锁定
    const userLoginLimiter = new LoginLimiter(config.maxLoginAttempts, config.loginLockoutTime, clock);
    const emailCodeLimiter = new EmailCodeLimiter({
        perIpLimit: config.emailCodeIpHourlyLimit,
        globalLimit: config.emailCodeGlobalHourlyLimit,
        clock,
    });
    const storageCheckState = new Map();

    /** 清理过期的登录限制记录和验证码（由启动脚本定时调用） */
    function cleanupExpiredRecords() {
        adminLoginLimiter.cleanup();
        userLoginLimiter.cleanup();
        emailService.cleanup();
        emailCodeLimiter.cleanup();
    }

    async function enforceStorageLimits() {
        try {
            const servers = dataStore.getServers();
            if (!servers.length) {
                return;
            }

            const users = dataStore.getUsers();

            for (const server of servers) {
                if (!server.storageLimitBytes || !server.localDataRoot) {
                    continue;
                }

                const intervalMinutes = Number(server.storageCheckIntervalMinutes ?? 5);
                const intervalMs = Number.isFinite(intervalMinutes) && intervalMinutes > 0
                    ? intervalMinutes * 60 * 1000
                    : 5 * 60 * 1000;
                const lastChecked = storageCheckState.get(server.id) || 0;
                if (clock.now() - lastChecked < intervalMs) {
                    continue;
                }
                storageCheckState.set(server.id, clock.now());

                const serverUsers = users.filter(u => Number(u.serverId) === Number(server.id));
                if (!serverUsers.length) {
                    continue;
                }

                const client = createSillyTavernClient(server);

                for (const user of serverUsers) {
                    const normalizedHandle = normalizeHandle(user.handle);
                    if (!normalizedHandle) {
                        continue;
                    }

                    const userRoot = path.join(server.localDataRoot, normalizedHandle);
                    let usageBytes = 0;
                    try {
                        usageBytes = await getDirectorySize(userRoot);
                    } catch (error) {
                        console.error('读取用户目录大小失败:', normalizedHandle, error?.message || error);
                        continue;
                    }

                    dataStore.updateUser(normalizedHandle, {
                        lastQuotaUsageBytes: usageBytes,
                        lastQuotaCheckedAt: new Date(clock.now()).toISOString(),
                    });

                    if (usageBytes >= server.storageLimitBytes) {
                        if (!user.quotaDisabledAt) {
                            try {
                                await client.disableUser({ handle: normalizedHandle });
                                dataStore.updateUser(normalizedHandle, {
                                    quotaDisabledAt: new Date(clock.now()).toISOString(),
                                });
                                console.log(`[存储限额] 用户 ${normalizedHandle} 空间超限 (${usageBytes} >= ${server.storageLimitBytes})，已自动禁用账号。`);
                            } catch (error) {
                                console.error('禁用超限用户失败:', normalizedHandle, error?.message || error);
                            }
                        }
                    } else {
                        if (user.quotaDisabledAt) {
                            try {
                                await client.enableUser({ handle: normalizedHandle });
                                dataStore.updateUser(normalizedHandle, {
                                    quotaDisabledAt: null,
                                });
                                console.log(`[存储限额] 用户 ${normalizedHandle} 空间已恢复至安全范围，已自动解封账号。`);
                            } catch (error) {
                                console.error('自动解封用户失败:', normalizedHandle, error?.message || error);
                            }
                        }
                    }
                }
            }
        } catch (error) {
            console.error('执行存储限额检查失败:', error?.message || error);
        }
    }

    const app = express();
    app.set('trust proxy', config.trustProxy ?? false);

    // 没配置可信代理却收到转发头：多半部署在反向代理后面但忘了配置。此时所有访客都被识别成代理的地址，
    // 按 IP 的注册限制、登录锁定、验证码限次会把所有访客算作同一个人。只提醒一次，避免刷屏。
    let warnedUntrustedForwardedFor = false;
    if (!config.trustProxy) {
        app.use((req, _res, next) => {
            if (!warnedUntrustedForwardedFor && req.headers['x-forwarded-for']) {
                warnedUntrustedForwardedFor = true;
                console.warn(`[安全提示] 收到了 X-Forwarded-For 请求头（对端地址 ${getClientIp(req)}），但未配置 TRUSTED_PROXY，转发头被忽略。`
                    + '如果服务部署在反向代理后面，所有访客都会被识别成代理的地址：按 IP 的注册限制、登录锁定和验证码限次会把所有访客当成同一个人。'
                    + '请在 .env 中配置 TRUSTED_PROXY（例如同机 Nginx 填 loopback）。');
            }
            next();
        });
    }
    app.use(helmet({
        contentSecurityPolicy: false,
        originAgentCluster: false, // 禁用 Origin-Agent-Cluster 头，避免浏览器的 agent cluster 警告
    }));

    // 安全中间件：规范化路径，防止双斜杠绕过
    app.use((req, res, next) => {
        if (req.url.includes('//')) {
            const normalizedUrl = req.url.replace(/\/+/g, '/');
            return res.redirect(301, normalizedUrl);
        }
        next();
    });

    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));

    // 会话配置（用于暂存第三方登录握手、补交凭证数据和选服要用的明文密码）
    app.use(session({
        secret: config.sessionSecret,
        resave: false,
        saveUninitialized: false,
        cookie: {
            secure: config.cookieSecure,
            httpOnly: true,
            maxAge: 30 * 60 * 1000, // 30 分钟
            sameSite: 'lax', // 增加CSRF保护
        },
    }));
    // 路由只通过会话 module 读写会话状态
    app.use((req, _res, next) => {
        req.accountSession = createAccountSession(req.session);
        next();
    });
    const publicDir = path.join(__dirname, '../public');
    const registerHtmlPath = path.join(publicDir, 'register.html');
    const selectServerHtmlPath = path.join(publicDir, 'select-server.html');
    const loginHtmlPath = path.join(publicDir, 'login.html');
    const backupUpload = multer({
        dest: config.backupUploadDir,
        limits: { fileSize: config.backupMaxUploadBytes, files: 1 },
    }).single('backup');
    /** 接收备份上传；超过大小上限时返回 413（multer 会删除已写入的部分文件） */
    function receiveBackupUpload(req, res, next) {
        backupUpload(req, res, (error) => {
            if (!error) {
                return next();
            }
            if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
                const limitMb = Math.round((config.backupMaxUploadBytes / 1024 / 1024) * 10) / 10;
                return res.status(413).json({ success: false, message: `备份文件过大，上传上限为 ${limitMb} MB` });
            }
            if (error instanceof multer.MulterError) {
                return res.status(400).json({ success: false, message: `上传失败：${error.message}` });
            }
            next(error);
        });
    }

    app.get('/health', (_req, res) => {
        res.json({
            status: 'ok',
        });
    });

    // 获取注册配置
    app.get('/api/config', (_req, res) => {
        res.json({
            requireInviteCode: config.requireInviteCode || false,
            requireEmailVerification: config.requireEmailVerification || false,
            enableIpLimit: config.enableIpLimit || false,
        });
    });

    // 发送邮箱验证码
    app.post('/api/email/send-code', async (req, res) => {
        // 未开启邮箱验证时接口不可用，避免被拿来用站点的 SMTP 账号群发邮件
        if (!config.requireEmailVerification) {
            return res.status(404).json({
                success: false,
                message: '未开启邮箱验证',
            });
        }

        try {
            const { email } = req.body;

            if (!email || typeof email !== 'string') {
                return res.status(400).json({
                    success: false,
                    message: '邮箱地址不能为空',
                });
            }

            // 验证邮箱格式
            if (!EMAIL_PATTERN.test(email.trim())) {
                return res.status(400).json({
                    success: false,
                    message: '邮箱格式不正确',
                });
            }

            // 检查邮箱是否已被注册
            if (dataStore.isEmailUsed(email)) {
                return res.status(409).json({
                    success: false,
                    message: '该邮箱已被注册，请使用其他邮箱或直接登录',
                });
            }

            // 按 IP 和全站每小时限次
            const quota = emailCodeLimiter.acquire(getClientIp(req));
            if (!quota.allowed) {
                const waitMinutes = Math.max(1, Math.ceil(quota.retryAfterMs / 60000));
                res.set('Retry-After', String(Math.ceil(quota.retryAfterMs / 1000)));
                return res.status(429).json({
                    success: false,
                    message: quota.scope === 'ip'
                        ? `发送验证码过于频繁，请 ${waitMinutes} 分钟后再试`
                        : `站点验证码发送量已达上限，请 ${waitMinutes} 分钟后再试`,
                    retryAfterSeconds: Math.ceil(quota.retryAfterMs / 1000),
                });
            }

            // 发送验证码；发送失败（含同一邮箱冷却未到）不占用额度
            let result;
            try {
                result = await emailService.sendVerificationCode(email.trim());
            } catch (error) {
                quota.release();
                throw error;
            }
            res.json(result);

        } catch (error) {
            console.error('发送验证码失败:', error);
            res.status(500).json({
                success: false,
                message: error.message || '发送验证码失败，请稍后重试',
            });
        }
    });

    function sendRegisterPage(res) {
        res.sendFile(registerHtmlPath);
    }

    app.get('/', (req, res) => {
        if (req.accountSession.currentAccount()) {
            return res.redirect('/select-server');
        }
        res.redirect('/login');
    });

    app.get('/login', (req, res) => {
        if (req.accountSession.currentAccount()) {
            return res.redirect('/select-server');
        }
        res.sendFile(loginHtmlPath);
    });

    /** 登录被锁定时的统一响应：429，提示还要等几分钟 */
    function sendLoginLocked(res, checkResult) {
        const lockMinutes = checkResult.lockMinutes || Math.ceil((checkResult.lockUntil.getTime() - clock.now()) / 60000);
        return res.status(429).json({
            success: false,
            message: `登录尝试次数过多，请 ${lockMinutes} 分钟后再试`,
            lockUntil: checkResult.lockUntil,
        });
    }

    /**
     * 用户登录限流：按客户端 IP 和用户名分别计数，任一被锁定就拒绝。
     * 结果按响应状态记账：401 记一次失败，200 清除该 IP 和该用户名的失败计数。
     */
    function throttleUserLogin(req, res, next) {
        const keys = [`ip:${getClientIp(req)}`];
        const handle = typeof req.body?.handle === 'string' ? normalizeHandle(req.body.handle) : '';
        if (handle) {
            keys.push(`user:${handle}`);
        }

        const blocked = keys.map(key => userLoginLimiter.check(key)).find(result => !result.allowed);
        if (blocked) {
            return sendLoginLocked(res, blocked);
        }

        res.on('finish', () => {
            if (res.statusCode === 401) {
                keys.forEach(key => userLoginLimiter.recordFailure(key));
            } else if (res.statusCode === 200) {
                keys.forEach(key => userLoginLimiter.clear(key));
            }
        });
        next();
    }

    app.post('/api/login', throttleUserLogin, (req, res) => {
        const { handle } = req.body;
        // 与注册、选服时重设密码一样去掉首尾空格
        const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
        if (!handle || !password) {
            return res.status(400).json({ success: false, message: '用户名和密码不能为空' });
        }

        // 标准化 handle
        const normalizedHandle = normalizeHandle(handle);

        const user = dataStore.getUserByHandle(normalizedHandle);
        if (!user) {
            // 模糊错误信息以提高安全性
            return res.status(401).json({ success: false, message: '用户不存在或密码错误' });
        }

        // 禁止第三方登录用户使用账号密码方式登录
        if (isOAuthUser(user)) {
            return res.status(403).json({
                success: false,
                message: '该账户为第三方登录账户，请通过相应的第三方登录入口登录',
            });
        }

        // 与本地保存的 scrypt 哈希做常数时间比较（旧数据里的明文密码已在启动时迁移成哈希）
        if (!verifyPassword(password, user.password)) {
            return res.status(401).json({ success: false, message: '用户不存在或密码错误' });
        }

        req.accountSession.switchAccount(user.handle);
        // 待选服的账号：暂存刚验证过的明文密码，选服时用它在服务器上开号
        if (!isProvisioned(user)) {
            req.accountSession.stashPassword(user.handle, password);
        }
        res.json({ success: true, redirectUrl: '/select-server' });
    });

    // 退出登录；没有当前账号时也算成功
    app.post('/api/logout', (req, res) => {
        const handle = req.accountSession.currentAccount();
        const provider = handle ? oauthProviderOf(dataStore.getUserByHandle(handle)) : null;
        req.accountSession.logout();
        res.json({
            success: true,
            redirectUrl: '/login',
            // 浏览器里可能还登录着提供商那边，由登录页提醒
            ...(provider ? { oauthProviderName: OAUTH_PROVIDER_NAMES[provider] ?? provider } : {}),
        });
    });

    app.get('/register', (_req, res) => {
        sendRegisterPage(res);
    });

    app.get('/select-server', (req, res) => {
        // 有当前账号（待选服或已开通）才能打开
        if (!req.accountSession.currentAccount()) {
            return res.redirect('/login');
        }
        res.sendFile(selectServerHtmlPath);
    });

    app.post('/register', (req, res) => {
        try {
            const result = registration.registerManually(req.body ?? {}, getClientIp(req));
            if (!result.ok) {
                return sendRegistrationFailure(res, result);
            }
            const { account, password, passwordGenerated } = result;
            req.accountSession.switchAccount(account.handle);
            req.accountSession.stashPassword(account.handle, password);

            res.status(201).json({
                success: true,
                handle: account.handle,
                // 系统生成的密码只在这次响应里返回一次
                ...(passwordGenerated ? { generatedPassword: password } : {}),
                redirectUrl: '/select-server',
                message: '账号创建成功，请选择服务器',
            });
        } catch (error) {
            console.error('注册请求失败：', error);
            res.status(500).json({
                success: false,
                message: error.message ?? '发生未知错误，请稍后再试。',
            });
        }
    });

    // 获取可用服务器列表（给用户选服用）
    app.get('/api/servers/available', (req, res) => {
        try {
            const handle = req.accountSession.currentAccount();
            const user = handle ? dataStore.getUserByHandle(handle) : null;

            const allUsers = dataStore.getUsers();
            const allServers = dataStore.getActiveServers();

            // 有当前账号时（待选服和已开通都一样）返回所有启用的服务器，暂停注册的用 registrationPaused 标出，
            // 能看介绍，但选服时会被拒绝；没有当前账号时只返回没暂停注册的
            const filteredServers = user
                ? allServers
                : allServers.filter(s => !s.registrationPaused);

            const servers = filteredServers.map(s => {
                // 兼容旧数据：旧账号记录里的 serverId 或 server.id 可能是字符串
                const serverNumericId = Number(s.id);
                const registeredUserCount = allUsers.filter(u => {
                    if (u.serverId == null) return false;
                    return Number(u.serverId) === serverNumericId;
                }).length;
                return {
                    // 对外统一返回数字类型的 id，方便前端严格比较
                    id: serverNumericId,
                    name: s.name,
                    url: s.url,
                    description: s.description || '',
                    provider: s.provider || '',
                    maintainer: s.maintainer || '',
                    contact: s.contact || '',
                    announcement: s.announcement || '',
                    registeredUserCount,
                    registrationPaused: s.registrationPaused === true,  // 是否暂停注册
                };
            });
            res.json({ success: true, servers });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

        // 获取当前用户状态
    app.get('/api/user/status', (req, res) => {
        const handle = req.accountSession.currentAccount();
        if (!handle) {
            return res.status(401).json({ success: false, loggedIn: false });
        }
        const user = dataStore.getUserByHandle(handle);
        if (!user) {
                return res.status(404).json({ success: false, loggedIn: false });
        }

        // 兼容旧数据：serverId 可能是字符串，将其标准化为数字
        const normalizedServerId = user.serverId != null ? Number(user.serverId) : null;
        const server = normalizedServerId != null ? dataStore.getServerById(normalizedServerId) : null;

        // 排除敏感信息：密码
        const safeUser = { ...user };
        delete safeUser.password;

        // OAuth 回调生成的随机密码没有别的展示途径，只在选服页第一次查询时返回一次
        const generatedPassword = !isProvisioned(safeUser)
            ? req.accountSession.takePasswordToShow()
            : undefined;

        res.json({
            success: true,
            loggedIn: true,
            handle: safeUser.handle,
            serverId: normalizedServerId,
            serverUrl: server ? server.url : null,
            serverName: server ? server.name : null,
            registrationStatus: safeUser.registrationStatus,
            ...(generatedPassword ? { generatedPassword } : {}),
        });
    });

    // 选服：在所选服务器上开号
    app.post('/api/users/bind-server', async (req, res) => {
        const handle = req.accountSession.currentAccount();
        if (!handle) {
            return res.status(401).json({ success: false, message: '登录已过期，请重新登录' });
        }
        if (!isForCurrentAccount(req)) {
            return res.status(409).json({ success: false, message: ACCOUNT_CHANGED_MESSAGE });
        }
        try {
            const account = dataStore.getUserByHandle(handle);
            if (!account) {
                return res.status(404).json({ success: false, message: '用户不存在' });
            }
            const result = await registration.selectServer({
                account,
                serverId: req.body?.serverId,
                stashedPassword: req.accountSession.stashedPassword(),
                newPassword: req.body?.password,
            });
            if (!result.ok) {
                return sendRegistrationFailure(res, result);
            }
            // 账号已开通，暂存的明文密码不再需要。开号期间用户可能退出或换了账号，以最新的会话为准
            await refreshAccountSession(req);
            req.accountSession.clearStashedPassword(handle);
            res.json({ success: true, loginUrl: result.loginUrl, message: '注册成功！' });
        } catch (error) {
            // SillyTavern 开号失败已在注册 module 里变成 reason，走到这里的只有本系统的 bug
            console.error('选服请求失败：', error);
            res.status(500).json({ success: false, message: `注册失败: ${error.message}` });
        }
    });

    // 下载用户备份（通过 SillyTavern API）
    app.post('/api/users/backup-download', async (req, res) => {
        try {
            const handle = req.accountSession.currentAccount();
            if (!handle) {
                return res.status(401).json({ success: false, message: '登录已过期，请重新登录' });
            }
            if (!isForCurrentAccount(req)) {
                return res.status(409).json({ success: false, message: ACCOUNT_CHANGED_MESSAGE });
            }

            const user = dataStore.getUserByHandle(handle);
            if (!user) {
                return res.status(404).json({ success: false, message: '用户不存在' });
            }

            const serverId = req.body?.serverId ?? user.serverId;
            if (!serverId || Number(serverId) !== Number(user.serverId)) {
                return res.status(403).json({ success: false, message: '无权访问该服务器的备份' });
            }

            const server = dataStore.getServerById(serverId);
            if (!server) {
                return res.status(404).json({ success: false, message: '服务器不存在' });
            }

            const client = createSillyTavernClient(server);

            const upstream = await client.downloadBackup({ handle: user.handle });
            const contentType = upstream.headers.get('content-type') || 'application/zip';
            const disposition = upstream.headers.get('content-disposition');

            res.status(200);
            res.setHeader('content-type', contentType);
            if (disposition) {
                res.setHeader('content-disposition', disposition);
            } else {
                res.attachment(`${user.handle}-backup.zip`);
            }

            upstream.body.pipe(res);
        } catch (error) {
            res.status(500).json({ success: false, message: error.message || '下载备份失败' });
        }
    });

    // 应用用户备份（同机模式）
    /**
     * 应用备份，返回 [状态码, 响应体]。不直接发送响应，好让调用方先删掉上传文件再回复。
     * @returns {Promise<[number, object]>}
     */
    async function applyBackup(req) {
        const clientIp = getClientIp(req);
        try {
            const handle = req.accountSession.currentAccount();
            if (!handle) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'no-session', ip: clientIp }));
                return [401, { success: false, message: '登录已过期，请重新登录' }];
            }
            if (!isForCurrentAccount(req)) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'account-changed', handle, ip: clientIp }));
                return [409, { success: false, message: ACCOUNT_CHANGED_MESSAGE }];
            }

            const user = dataStore.getUserByHandle(handle);
            if (!user) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'user-not-found', handle, ip: clientIp }));
                return [404, { success: false, message: '用户不存在' }];
            }

            const serverId = req.body?.serverId ?? user.serverId;
            if (!serverId || Number(serverId) !== Number(user.serverId)) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'server-mismatch', handle, serverId, userServerId: user.serverId, ip: clientIp }));
                return [403, { success: false, message: '无权操作该服务器的备份' }];
            }

            const server = dataStore.getServerById(serverId);
            if (!server) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'server-not-found', handle, serverId, ip: clientIp }));
                return [404, { success: false, message: '服务器不存在' }];
            }

            if (!server.localDataRoot) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'missing-local-data-root', handle, serverId, ip: clientIp }));
                return [400, { success: false, message: '仅同机部署可应用备份，请先在服务器管理中配置本体数据目录' }];
            }

            if (!req.file) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'missing-file', handle, serverId, ip: clientIp }));
                return [400, { success: false, message: '未检测到备份文件' }];
            }

            const normalizedHandle = normalizeHandle(user.handle);
            if (!normalizedHandle) {
                return [400, { success: false, message: '用户名无效' }];
            }

            const userRoot = path.join(server.localDataRoot, normalizedHandle);
            const resolvedUserRoot = path.resolve(userRoot);
            const zipPath = req.file.path;

            await appendLog(formatLogLine('INFO', {
                action: 'backup-apply',
                stage: 'start',
                handle: normalizedHandle,
                serverId,
                zipPath,
                userRoot,
                ip: clientIp,
            }));

            try {
                // 校验用户数据路径在预期的 localDataRoot 范围内，防止误删
                const resolvedDataRoot = path.resolve(server.localDataRoot);
                if (!resolvedUserRoot.startsWith(resolvedDataRoot + path.sep)) {
                    return [400, {
                        success: false,
                        message: '用户数据路径异常，操作已拒绝',
                    }];
                }

                const { entryCount } = await restoreUserBackup({
                    zipPath,
                    userRoot: resolvedUserRoot,
                    maxEntries: config.backupMaxEntries,
                    maxUncompressedBytes: config.backupMaxUncompressedBytes,
                });
                await appendLog(formatLogLine('INFO', {
                    action: 'backup-apply',
                    stage: 'completed',
                    handle: normalizedHandle,
                    count: entryCount,
                }));
            } catch (error) {
                if (error instanceof BackupRejectedError) {
                    await appendLog(formatLogLine('WARN', {
                        action: 'backup-apply',
                        stage: 'rejected',
                        handle: normalizedHandle,
                        message: error.message,
                    }));
                    return [400, { success: false, message: error.message }];
                }
                throw error;
            }

            return [200, { success: true, message: '备份已应用，重新登录后生效' }];
        } catch (error) {
            await appendLog(formatLogLine('ERROR', {
                action: 'backup-apply',
                stage: 'failed',
                message: error?.message || error,
            }));
            return [500, { success: false, message: error.message || '应用备份失败' }];
        }
    }

    app.post('/api/users/backup-apply', receiveBackupUpload, async (req, res) => {
        let result;
        try {
            result = await applyBackup(req);
        } finally {
            // 无论走哪条返回路径，都在回复前删除上传的文件
            if (req.file?.path) {
                await fsPromises.rm(req.file.path, { force: true });
            }
        }
        const [status, body] = result;
        res.status(status).json(body);
    });

    // 从请求中获取基础 URL（用于 OAuth 回调）
    function getRequestBaseUrl(req) {
        // 优先使用配置的 baseRegisterUrl
        if (config.baseRegisterUrl && config.baseRegisterUrl !== `http://localhost:${config.port}`) {
            return config.baseRegisterUrl;
        }

        // 从请求头中获取协议和主机
        const protocol = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http');
        const host = req.headers.host || `${req.socket?.remoteAddress || 'localhost'}:${config.port}`;

        return `${protocol}://${host}`;
    }

    // OAuth 路由
    app.get('/oauth/auth/:provider', (req, res) => {
        const { provider } = req.params;
        const validProviders = ['github', 'discord', 'linuxdo'];

        if (!validProviders.includes(provider)) {
            return res.status(400).json({
                success: false,
                message: `不支持的 OAuth 提供商: ${provider}`,
            });
        }

        try {
            const requestBaseUrl = getRequestBaseUrl(req);
            const { url, state } = oauthService.getAuthUrl(provider, requestBaseUrl, {
                reauthenticate: req.accountSession.needsReauthentication(),
            });
            // 将 state 和 baseUrl 存储到会话中（回调时需要）
            req.accountSession.startOAuthHandshake({ state, provider, baseUrl: requestBaseUrl });
            res.redirect(url);
        } catch (error) {
            console.error(`OAuth 授权失败 (${provider}):`, error);
            res.status(500).json({
                success: false,
                message: error.message || 'OAuth 授权失败',
            });
        }
    });

    // OAuth 回调路由
    app.get('/oauth/callback/:provider', async (req, res) => {
        const { provider } = req.params;
        const { code, state } = req.query;

        // 验证并消费握手：无论成败，这次握手都作废。之前暂存的补交凭证数据也一并丢掉：
        // 这次回调要么失败，要么直接登录、建档，要么重新暂存一份
        const handshake = req.accountSession.consumeOAuthHandshake(state);
        req.accountSession.clearOAuthState();
        const sendInvalidHandshake = () => res.status(400).send(renderOAuthErrorPage({
            title: 'OAuth 验证失败',
            heading: 'OAuth 验证失败',
            message: 'State 验证失败，请重试。',
            backUrl: '/',
            backText: '返回注册页面',
        }));
        if (!handshake) {
            return sendInvalidHandshake();
        }

        if (!code) {
            return res.status(400).send(renderOAuthErrorPage({
                title: 'OAuth 授权失败',
                heading: 'OAuth 授权失败',
                message: '未收到授权码，请重试。',
                backUrl: '/',
                backText: '返回注册页面',
            }));
        }

        try {
            // 获取回调时使用的基础 URL（优先使用会话中保存的，否则从请求中获取）
            const requestBaseUrl = handshake.baseUrl || getRequestBaseUrl(req);

            let userInfo;
            let handshakeStillValid;
            try {
                // 交换授权码获取访问令牌
                const accessToken = await oauthService.exchangeCode(provider, code, requestBaseUrl);

                // 获取用户信息
                userInfo = await oauthService.getUserInfo(provider, accessToken);
            } finally {
                // 等待提供商期间用户可能退出了，握手也就不在了。重新读到的会话里握手还没作废，再消费一次
                await refreshAccountSession(req);
                handshakeStillValid = req.accountSession.consumeOAuthHandshake(state) !== null;
                req.accountSession.clearOAuthState();
            }
            if (!handshakeStillValid) {
                return sendInvalidHandshake();
            }

            const entered = registration.enterWithThirdPartyIdentity({
                provider,
                oauthId: userInfo.id,
                username: userInfo.username,
                displayName: userInfo.displayName,
            }, getClientIp(req));
            if (!entered.ok) {
                return sendOAuthCallbackFailure(res, entered);
            }
            if (entered.outcome === EntryOutcome.NEEDS_CREDENTIALS) {
                req.accountSession.stashCredentialsSubmission(entered.submission);
                return res.redirect('/oauth/invite');
            }
            // 已有账号直接登录，或刚建档
            switchToEnteredAccount(req.accountSession, entered);
            res.redirect('/select-server');

        } catch (error) {
            console.error(`OAuth 回调处理失败 (${provider}):`, error);

            res.status(500).send(renderOAuthErrorPage({
                title: '第三方登录失败',
                heading: '第三方登录失败',
                message: `注册失败: ${error.message || '注册失败，请稍后再试'}`,
                backUrl: '/login',
                backText: '返回登录',
            }));
        }
    });

    // 补交凭证页
    app.get('/oauth/invite', (req, res) => {
        if (!req.accountSession.credentialsSubmission()) {
            return res.redirect('/');
        }
        res.sendFile(path.join(publicDir, 'oauth-invite.html'));
    });

    // 补交凭证 API：邀请码 / 邮箱验证
    app.post('/oauth/invite', (req, res) => {
        try {
            const result = registration.registerWithSubmittedCredentials(
                req.accountSession.credentialsSubmission(),
                req.body ?? {},
            );
            if (!result.ok) {
                // IP 名额已用完时补交凭证没有意义了，清掉暂存数据；其余失败可以改了凭证再提交
                if (result.reason === FailureReason.IP_LIMIT_REACHED) {
                    req.accountSession.clearOAuthState();
                }
                return sendRegistrationFailure(res, result);
            }

            req.accountSession.clearOAuthState();
            if (result.outcome === EntryOutcome.SIGNED_IN) {
                // 第三方身份已在别处建档（例如另一个标签页）：直接登录
                switchToEnteredAccount(req.accountSession, result);
                return res.json({
                    success: false,
                    isAlreadyRegistered: true,
                    handle: result.account.handle,
                    loginUrl: '/select-server',
                    message: '该账号已完成注册，正在为您直接登录',
                });
            }

            // 刚建档：生成的密码只在这次响应里返回
            req.accountSession.switchAccount(result.account.handle);
            req.accountSession.stashPassword(result.account.handle, result.password);
            res.json({
                success: true,
                handle: result.account.handle,
                generatedPassword: result.password,
                // 此时账号还是待选服，先进入本系统的选服页，选好服务器后再在那台服务器上开号
                loginUrl: '/select-server',
                redirectUrl: '/select-server',
            });
        } catch (error) {
            console.error('补交凭证建档失败:', error);
            res.status(500).json({
                success: false,
                message: error.message || '创建用户失败，请稍后再试',
            });
        }
    });

    // 获取可用的 OAuth 提供商
    app.get('/oauth/providers', (_req, res) => {
        const providers = [];

        // 检查 GitHub OAuth 是否启用且配置完整
        if (config.oauthEnabled?.github && config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET) {
            providers.push({ id: 'github', name: OAUTH_PROVIDER_NAMES.github, icon: 'github' });
        }

        // 检查 Discord OAuth 是否启用且配置完整
        if (config.oauthEnabled?.discord && config.DISCORD_CLIENT_ID && config.DISCORD_CLIENT_SECRET) {
            providers.push({ id: 'discord', name: OAUTH_PROVIDER_NAMES.discord, icon: 'discord' });
        }

        // 检查 Linux.do OAuth 是否启用且配置完整
        if (config.oauthEnabled?.linuxdo && config.LINUXDO_CLIENT_ID && config.LINUXDO_CLIENT_SECRET) {
            providers.push({ id: 'linuxdo', name: OAUTH_PROVIDER_NAMES.linuxdo, icon: 'linuxdo' });
        }

        res.json({ providers });
    });

    // ==================== 管理员面板路由 ====================

    // 管理员登录页面（使用可配置路径）
    app.get(config.adminLoginPath, (_req, res) => {
        res.sendFile(path.join(publicDir, 'admin-login.html'));
    });

    // 管理员登录 API（带防暴力破解）
    app.post('/api/admin/login', (req, res) => {
        const { password } = req.body;
        const clientIp = getClientIp(req);

        // 检查登录限制
        const checkResult = adminLoginLimiter.check(clientIp);
        if (!checkResult.allowed) {
            return sendLoginLocked(res, checkResult);
        }

        if (verifyAdminPassword(password, config.adminPanelPassword)) {
            // 登录成功，清除失败记录
            adminLoginLimiter.clear(clientIp);
            req.session.isAdmin = true;

            const adminPanelPath = config.adminPanelPath || '/admin';
            console.log(`[管理员登录] IP: ${clientIp}, 跳转路径: ${adminPanelPath}`);

            res.json({ 
                success: true,
                adminPanelPath: adminPanelPath,
            });
        } else {
            // 登录失败，记录失败尝试
            adminLoginLimiter.recordFailure(clientIp);
            const remaining = checkResult.remainingAttempts - 1;
            res.status(401).json({
                success: false,
                message: remaining > 0 ? `密码错误，剩余尝试次数：${remaining}` : '密码错误，账户已被锁定',
                remainingAttempts: remaining,
            });
        }
    });

    // 管理员登出
    app.post('/api/admin/logout', (req, res) => {
        req.session.destroy((err) => {
            if (err) {
                return res.status(500).json({ success: false, message: '登出失败' });
            }
            res.json({ success: true });
        });
    });

    // 管理员面板首页（使用可配置路径）
    app.get(config.adminPanelPath, requireAdminAuth(config), (_req, res) => {
        res.sendFile(path.join(publicDir, 'admin.html'));
    });

    // 获取用户列表（支持分页）
    app.get('/api/admin/users', requireAdminAuth(config), (req, res) => {
        try {
            const page = parseInt(req.query.page || '1', 10);
            const limit = parseInt(req.query.limit || '20', 10);

            if (page < 1) {
                return res.status(400).json({
                    success: false,
                    message: '页码必须大于 0',
                });
            }

            if (limit < 1 || limit > 100) {
                return res.status(400).json({
                    success: false,
                    message: '每页数量必须在 1-100 之间',
                });
            }

            const allUsers = dataStore.getUsers();
            const total = allUsers.length;
            const totalPages = Math.ceil(total / limit);
            const startIndex = (page - 1) * limit;
            const endIndex = startIndex + limit;

            // 将用户关联到 server 信息
            const servers = dataStore.getServers();
            const users = allUsers.slice(startIndex, endIndex).map(u => {
                // 兼容旧数据：serverId 可能是字符串
                const server = u.serverId != null ? servers.find(s => Number(s.id) === Number(u.serverId)) : undefined;
                // 排除敏感信息：密码
                const safeUser = { ...u };
                delete safeUser.password;
                return {
                    ...safeUser,
                    serverName: server ? server.name : (u.serverId ? '未知服务器' : '未选择')
                };
            });

            res.json({
                success: true,
                users,
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages,
                },
            });
        } catch (error) {
            res.status(500).json({
                success: false,
                message: error.message || '获取用户列表失败',
            });
        }
    });

    // 同步 SillyTavern 用户到本地记录
    app.post('/api/admin/users/sync', requireAdminAuth(config), async (req, res) => {
        try {
            const { serverId } = req.body ?? {};
            const servers = serverId ? [dataStore.getServerById(serverId)].filter(Boolean) : dataStore.getServers();

            if (!servers.length) {
                return res.status(404).json({ success: false, message: '未找到可用服务器' });
            }

            const summary = {
                totalServers: servers.length,
                syncedServers: 0,
                totalRemoteUsers: 0,
                added: 0,
                updated: 0,
                errors: [],
            };

            for (const server of servers) {
                try {
                    const client = createSillyTavernClient(server);

                    const remoteUsers = await client.listUsers();
                    summary.totalRemoteUsers += remoteUsers.length;

                    for (const remote of remoteUsers) {
                        const handle = normalizeHandle(remote.handle);
                        if (!handle) {
                            continue;
                        }

                        const existing = dataStore.getUserByHandle(handle);
                        if (existing) {
                            dataStore.updateUser(handle, {
                                name: remote.name || existing.name,
                                serverId: existing.serverId ?? server.id,
                                registrationStatus: existing.registrationStatus || AccountStatus.PROVISIONED,
                                syncedAt: new Date(clock.now()).toISOString(),
                                remoteCreatedAt: remote.created ?? existing.remoteCreatedAt,
                            });
                            summary.updated += 1;
                        } else {
                            dataStore.recordUser({
                                handle,
                                name: remote.name || handle,
                                registrationMethod: 'synced',
                                registrationStatus: AccountStatus.PROVISIONED,
                                serverId: server.id,
                                syncedAt: new Date(clock.now()).toISOString(),
                                remoteCreatedAt: remote.created ?? null,
                            });
                            summary.added += 1;
                        }
                    }

                    summary.syncedServers += 1;
                } catch (error) {
                    summary.errors.push({
                        serverId: server.id,
                        serverName: server.name,
                        message: error?.message || '同步失败',
                    });
                }
            }

            res.json({ success: summary.errors.length === 0, summary });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message || '同步用户失败' });
        }
    });

    // 删除 SillyTavern 用户
    app.post('/api/admin/users/delete-remote', requireAdminAuth(config), async (req, res) => {
        try {
            const { handle, serverId, purge } = req.body ?? {};
            if (!handle || !serverId) {
                return res.status(400).json({ success: false, message: '缺少必要参数' });
            }

            const server = dataStore.getServerById(serverId);
            if (!server) {
                return res.status(404).json({ success: false, message: '服务器不存在' });
            }

            const client = createSillyTavernClient(server);

            await client.deleteUser({ handle, purge: !!purge });
            dataStore.deleteUser(normalizeHandle(handle));
            res.json({ success: true });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message || '删除用户失败' });
        }
    });

    // 修改 SillyTavern 用户密码
    app.post('/api/admin/users/change-password-remote', requireAdminAuth(config), async (req, res) => {
        try {
            const { handle, serverId, newPassword } = req.body ?? {};
            if (!handle || !serverId || !newPassword) {
                return res.status(400).json({ success: false, message: '缺少必要参数' });
            }

            const server = dataStore.getServerById(serverId);
            if (!server) {
                return res.status(404).json({ success: false, message: '服务器不存在' });
            }

            const client = createSillyTavernClient(server);

            await client.changePassword({ handle, newPassword });
            res.json({ success: true });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message || '修改密码失败' });
        }
    });

    // 获取服务器列表（管理员用）
    app.get('/api/admin/servers', requireAdminAuth(config), (req, res) => {
        try {
            const servers = dataStore.getServers();
            const users = dataStore.getUsers();

            const enriched = servers.map(s => {
                const serverNumericId = Number(s.id);
                const registeredUserCount = users.filter(u => {
                    if (u.serverId == null) return false;
                    return Number(u.serverId) === serverNumericId;
                }).length;
                // 排除敏感信息：管理员用户名和密码
                const safeServer = { ...s };
                delete safeServer.admin_username;
                delete safeServer.admin_password;
                return {
                    ...safeServer,
                    id: serverNumericId,
                    registeredUserCount,
                    registrationPaused: s.registrationPaused === true,  // 确保返回布尔值，兼容旧数据
                    storageLimitValue: s.storageLimitValue ?? null,
                    storageLimitUnit: s.storageLimitUnit || 'mb',
                    storageCheckIntervalMinutes: s.storageCheckIntervalMinutes ?? 5,
                };
            });

            res.json({ success: true, servers: enriched });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

    // 添加服务器
    app.post('/api/admin/servers', requireAdminAuth(config), async (req, res) => {
        try {
            const { 
                name, 
                url, 
                admin_username, 
                admin_password,
                // 可选展示字段
                description,
                provider,
                maintainer,
                contact,
                announcement,
            } = req.body;

            // 验证连接
            const tempClient = createSillyTavernClient({ url, admin_username, admin_password });

            const testResult = await tempClient.testConnection();
            if (!testResult.success) {
                 return res.status(400).json({ success: false, message: `连接失败: ${testResult.message}` });
            }

            const rawLimitValue = req.body.storageLimitValue;
            const normalizedLimitValue = rawLimitValue === '' || rawLimitValue === null || rawLimitValue === undefined
                ? null
                : Number(rawLimitValue);
            const storageLimitBytes = resolveStorageLimitBytes(normalizedLimitValue, req.body.storageLimitUnit);
            const rawIntervalValue = req.body.storageCheckIntervalMinutes;
            const normalizedInterval = rawIntervalValue === '' || rawIntervalValue === null || rawIntervalValue === undefined
                ? 5
                : Number(rawIntervalValue);
            const newServer = dataStore.addServer({
                name,
                url,
                admin_username,
                admin_password, // 注意：生产环境应加密存储
                localDataRoot: typeof req.body.localDataRoot === 'string' ? req.body.localDataRoot.trim() : '',
                storageLimitValue: normalizedLimitValue,
                storageLimitUnit: req.body.storageLimitUnit || 'mb',
                storageLimitBytes,
                storageCheckIntervalMinutes: Number.isFinite(normalizedInterval) && normalizedInterval > 0 ? normalizedInterval : 5,
                description,
                provider,
                maintainer,
                contact,
                announcement,
            });
            res.json({ success: true, server: newServer });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

    // 获取单个服务器详细信息（用于编辑，包含敏感信息）
    app.get('/api/admin/servers/:id', requireAdminAuth(config), (req, res) => {
        try {
            const { id } = req.params;
            const server = dataStore.getServerById(id);

            if (!server) {
                return res.status(404).json({ success: false, message: '服务器不存在' });
            }

            // 返回完整信息（包括管理员账号密码，仅管理员可见）
            res.json({ success: true, server });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

    // 更新服务器
    app.put('/api/admin/servers/:id', requireAdminAuth(config), async (req, res) => {
        try {
            const { id } = req.params;
            const { name, url, admin_username, admin_password, isActive, registrationPaused } = req.body;

            const server = dataStore.getServerById(id);
            if (!server) {
                return res.status(404).json({ success: false, message: '服务器不存在' });
            }

            // 构建更新对象，只包含提供的字段
            const updates = {};
            if (name !== undefined) updates.name = name;
            if (url !== undefined) updates.url = url;
            if (admin_username !== undefined && admin_username !== null && admin_username !== '') {
                updates.admin_username = admin_username;
            }
            // 密码：如果提供了新密码，则更新；如果为空字符串或未提供，则保留原密码
            if (admin_password !== undefined && admin_password !== null && admin_password !== '') {
                updates.admin_password = admin_password;
            }
            if (isActive !== undefined) updates.isActive = isActive;
            if (registrationPaused !== undefined) updates.registrationPaused = registrationPaused;

            // 如果更新了其他字段，也需要包含
            if (req.body.description !== undefined) updates.description = req.body.description;
            if (req.body.provider !== undefined) updates.provider = req.body.provider;
            if (req.body.maintainer !== undefined) updates.maintainer = req.body.maintainer;
            if (req.body.contact !== undefined) updates.contact = req.body.contact;
            if (req.body.announcement !== undefined) updates.announcement = req.body.announcement;
            if (req.body.localDataRoot !== undefined) {
                updates.localDataRoot = typeof req.body.localDataRoot === 'string' ? req.body.localDataRoot.trim() : '';
            }
            if (req.body.storageLimitValue !== undefined || req.body.storageLimitUnit !== undefined) {
                const rawLimitValue = req.body.storageLimitValue;
                const normalizedLimitValue = rawLimitValue === '' || rawLimitValue === null || rawLimitValue === undefined
                    ? null
                    : Number(rawLimitValue);
                const storageLimitBytes = resolveStorageLimitBytes(normalizedLimitValue, req.body.storageLimitUnit);
                updates.storageLimitValue = normalizedLimitValue;
                updates.storageLimitUnit = req.body.storageLimitUnit || 'mb';
                updates.storageLimitBytes = storageLimitBytes;
            }
            if (req.body.storageCheckIntervalMinutes !== undefined) {
                const rawIntervalValue = req.body.storageCheckIntervalMinutes;
                const normalizedInterval = rawIntervalValue === '' || rawIntervalValue === null || rawIntervalValue === undefined
                    ? 5
                    : Number(rawIntervalValue);
                updates.storageCheckIntervalMinutes = Number.isFinite(normalizedInterval) && normalizedInterval > 0 ? normalizedInterval : 5;
            }

            // 如果更改了连接信息，验证连接
            if (updates.url || updates.admin_username || updates.admin_password) {
                const tempClient = createSillyTavernClient({
                    url: updates.url || server.url,
                    admin_username: updates.admin_username || server.admin_username,
                    admin_password: updates.admin_password || server.admin_password,
                });
                const testResult = await tempClient.testConnection();
                if (!testResult.success) {
                    return res.status(400).json({ success: false, message: `连接失败: ${testResult.message}` });
                }
            }

            const updatedServer = dataStore.updateServer(id, updates);
            if (!updatedServer) {
                return res.status(500).json({ success: false, message: '服务器更新失败' });
            }

            const reloaded = dataStore.getServerById(id);
            if (!reloaded) {
                return res.status(500).json({ success: false, message: '服务器更新后读取失败' });
            }

            const mismatch = [];
            if (updates.localDataRoot !== undefined && (reloaded.localDataRoot || '') !== (updates.localDataRoot || '')) {
                mismatch.push('localDataRoot');
            }
            if (updates.storageLimitValue !== undefined && (reloaded.storageLimitValue ?? null) !== (updates.storageLimitValue ?? null)) {
                mismatch.push('storageLimitValue');
            }
            if (updates.storageCheckIntervalMinutes !== undefined && (reloaded.storageCheckIntervalMinutes ?? null) !== (updates.storageCheckIntervalMinutes ?? null)) {
                mismatch.push('storageCheckIntervalMinutes');
            }

            if (mismatch.length > 0) {
                return res.status(500).json({
                    success: false,
                    message: `服务器更新未持久化: ${mismatch.join(', ')}`,
                });
            }

            res.json({ success: true, server: reloaded });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

    // 删除服务器
    app.delete('/api/admin/servers/:id', requireAdminAuth(config), (req, res) => {
        try {
            const { id } = req.params;
            dataStore.deleteServer(id);
            res.json({ success: true });
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

    // 测试服务器连接
    app.post('/api/admin/servers/test', requireAdminAuth(config), async (req, res) => {
        try {
            const { url, admin_username, admin_password } = req.body;
            const tempClient = createSillyTavernClient({ url, admin_username, admin_password });
            const testResult = await tempClient.testConnection();
            if (testResult.success) {
                res.json({ success: true });
            } else {
                res.status(400).json({ success: false, message: testResult.message });
            }
        } catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    });

    // 获取邀请码列表（支持分页）
    app.get('/api/admin/invite-codes', requireAdminAuth(config), (req, res) => {
        try {
            const page = parseInt(req.query.page || '1', 10);
            const limit = parseInt(req.query.limit || '20', 10);

            if (page < 1) {
                return res.status(400).json({
                    success: false,
                    message: '页码必须大于 0',
                });
            }

            if (limit < 1 || limit > 100) {
                return res.status(400).json({
                    success: false,
                    message: '每页数量必须在 1-100 之间',
                });
            }

            const allCodes = dataStore.getInviteCodes();
            const total = allCodes.length;
            const totalPages = Math.ceil(total / limit);
            const startIndex = (page - 1) * limit;
            const endIndex = startIndex + limit;
            const codes = allCodes.slice(startIndex, endIndex);

            res.json({
                success: true,
                codes,
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages,
                },
            });
        } catch (error) {
            res.status(500).json({
                success: false,
                message: error.message || '获取邀请码列表失败',
            });
        }
    });

    // 创建邀请码
    app.post('/api/admin/invite-codes', requireAdminAuth(config), (req, res) => {
        try {
            const { count = 1, maxUses = 1, expiresAt = null } = req.body;

            if (count < 1 || count > 100) {
                return res.status(400).json({
                    success: false,
                    message: '邀请码数量必须在 1-100 之间',
                });
            }

            if (maxUses < 1 || maxUses > 1000) {
                return res.status(400).json({
                    success: false,
                    message: '最大使用次数必须在 1-1000 之间',
                });
            }

            const codes = inviteCodeService.createInviteCodes({
                count: parseInt(count, 10),
                maxUses: parseInt(maxUses, 10),
                expiresAt: expiresAt ? new Date(expiresAt) : null,
                createdBy: 'admin',
            });

            res.json({ success: true, codes });
        } catch (error) {
            res.status(500).json({
                success: false,
                message: error.message || '创建邀请码失败',
            });
        }
    });

    // 删除邀请码
    app.delete('/api/admin/invite-codes/:code', requireAdminAuth(config), (req, res) => {
        try {
            const { code } = req.params;
            const deleted = dataStore.deleteInviteCode(code);

            if (deleted) {
                res.json({ success: true });
            } else {
                res.status(404).json({
                    success: false,
                    message: '邀请码不存在',
                });
            }
        } catch (error) {
            res.status(500).json({
                success: false,
                message: error.message || '删除邀请码失败',
            });
        }
    });

    // 禁用/启用邀请码
    app.patch('/api/admin/invite-codes/:code', requireAdminAuth(config), (req, res) => {
        try {
            const { code } = req.params;
            const { isActive } = req.body;

            if (typeof isActive !== 'boolean') {
                return res.status(400).json({
                    success: false,
                    message: 'isActive 必须是布尔值',
                });
            }

            const updated = dataStore.toggleInviteCode(code, isActive);

            if (updated) {
                res.json({ success: true });
            } else {
                res.status(404).json({
                    success: false,
                    message: '邀请码不存在',
                });
            }
        } catch (error) {
            res.status(500).json({
                success: false,
                message: error.message || '更新邀请码失败',
            });
        }
    });

    // 获取统计信息
    app.get('/api/admin/stats', requireAdminAuth(config), (_req, res) => {
        try {
            const users = dataStore.getUsers();
            const codes = dataStore.getInviteCodes();
            const servers = dataStore.getServers();

            // 排除敏感信息：用户密码
            const safeRecentUsers = users.slice(-10).reverse().map(u => {
                const safeUser = { ...u };
                delete safeUser.password;
                return safeUser;
            });

            const stats = {
                totalUsers: users.length,
                totalInviteCodes: codes.length,
                activeInviteCodes: codes.filter(c => c.isActive).length,
                usedInviteCodes: codes.filter(c => c.usedCount > 0).length,
                totalServers: servers.length,
                activeServers: servers.filter(s => s.isActive).length,
                recentUsers: safeRecentUsers,
            };

            res.json({ success: true, stats });
        } catch (error) {
            res.status(500).json({
                success: false,
                message: error.message || '获取统计信息失败',
            });
        }
    });

    // 防止直接访问受保护的静态文件（必须通过路由访问）
    app.use((req, res, next) => {
        const protectedFiles = ['/admin.html', '/admin-login.html', '/oauth-invite.html', '/select-server.html'];
        if (protectedFiles.includes(req.path)) {
            return res.status(404).json({
                success: false,
                message: '接口不存在',
            });
        }
        next();
    });

    // 静态文件服务（放在路由之后，避免拦截管理员路由）
    app.use(express.static(publicDir));

    // Catch-all 路由（排除管理员路径）
    app.use((req, res) => {
        // 排除管理员相关路径
        if (req.path === config.adminLoginPath || req.path === config.adminPanelPath || req.path.startsWith('/api/admin')) {
            return res.status(404).json({
                success: false,
                message: '接口不存在',
            });
        }

        const accept = req.headers.accept ?? '';
        if (accept.includes('text/html')) {
            sendRegisterPage(res);
            return;
        }

        res.status(404).json({
            success: false,
            message: '接口不存在',
        });
    });

    // 定时任务由启动脚本挂载，工厂函数本身不启动任何定时器
    app.locals.maintenance = {
        cleanupExpiredRecords,
        enforceStorageLimits,
    };

    return app;
}
