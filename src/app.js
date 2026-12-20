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
import { resolveOAuthIdentity } from './oauthIdentity.js';
import { DataStore } from './dataStore.js';
import { InviteCodeService } from './inviteCodeService.js';
import { requireAdminAuth, verifyAdminPassword } from './adminAuth.js';
import LoginLimiter from './loginLimiter.js';
import { EmailService } from './emailService.js';
import { systemClock } from './clock.js';
import { generatePassword, hashPassword, verifyPassword } from './passwords.js';
import { assertSecureConfig } from './config.js';
import { getClientIp } from './clientIp.js';
import { EmailCodeLimiter } from './emailCodeLimiter.js';
import { BackupRejectedError, restoreUserBackup } from './backupRestore.js';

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

    /**
     * 校验注册请求里的邀请码（只校验，不扣次数）。
     * 未开启邀请码时忽略用户提交的内容，返回 code 为 null，不会被保存。
     * @returns {{ code: string | null } | { error: string }}
     */
    function checkSubmittedInviteCode(inviteCode) {
        if (!config.requireInviteCode) {
            return { code: null };
        }
        if (!inviteCode || typeof inviteCode !== 'string' || !inviteCode.trim()) {
            return { error: '邀请码不能为空' };
        }
        const code = inviteCode.trim().toUpperCase();
        const check = inviteCodeService.validate(code);
        if (!check.valid) {
            return { error: check.message };
        }
        return { code };
    }

    const IP_LIMIT_MESSAGE = '您的 IP 地址已注册过账号，每个 IP 只能注册一次';

    /** 开启 IP 限制时，该 IP 是否已经用掉了注册名额（还没选服的账号也算） */
    function ipLimitReached(clientIp) {
        return config.enableIpLimit && dataStore.hasIpRegistered(clientIp);
    }

    /**
     * 本地建档，建档成功后再原子地扣减邀请码。
     * 扣减时邀请码已不可用（例如被并发请求用完），撤销刚建的档并返回原因。
     * @returns {{ user: object } | { error: string }}
     */
    function recordUserConsumingInviteCode(userInfo) {
        const user = dataStore.recordUser(userInfo);
        if (!userInfo.inviteCode) {
            return { user };
        }
        const consumed = inviteCodeService.consume(userInfo.inviteCode, user.handle);
        if (!consumed.valid) {
            dataStore.deleteUser(user.handle);
            return { error: consumed.message };
        }
        return { user };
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

    // 会话配置（用于存储 OAuth state 和 pending 用户）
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
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (!emailRegex.test(email.trim())) {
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

    /**
     * 远程注册（选服）需要明文密码：只暂存在服务端会话里，不写进数据文件。
     * 记下所属用户，避免同一浏览器换了账号后把别人的密码用于远程注册。
     * showOnSelectServer：系统生成的密码没能在响应里交给用户（OAuth 回调是重定向），
     * 由选服页第一次查询用户状态时展示一次。
     */
    function stashPendingPassword(req, handle, password, { showOnSelectServer = false } = {}) {
        req.session.pendingPassword = { handle, password, showOnSelectServer };
    }

    /** 取出待在选服页展示的随机密码并标记为已展示；只有第一次调用能拿到 */
    function takePasswordToShow(req, handle) {
        const pending = getPendingPassword(req, handle);
        if (!pending?.showOnSelectServer) {
            return undefined;
        }
        pending.showOnSelectServer = false;
        return pending.password;
    }

    /** 取出暂存给该用户的明文密码，没有时返回 null */
    function getPendingPassword(req, handle) {
        const pending = req.session.pendingPassword;
        return pending && pending.handle === handle ? pending : null;
    }

    function clearPendingPassword(req) {
        delete req.session.pendingPassword;
    }

    /**
     * 还没完成选服的 OAuth 用户重新登录：旧会话里暂存的明文密码已经丢失，重新生成一个并暂存，
     * 由选服页展示一次。
     */
    function regeneratePendingPassword(req, user) {
        const password = generatePassword();
        dataStore.updateUser(user.handle, { password: hashPassword(password) });
        stashPendingPassword(req, user.handle, password, { showOnSelectServer: true });
    }

    function sendRegisterPage(res) {
        res.sendFile(registerHtmlPath);
    }

    app.get('/', (req, res) => {
        if (req.session.userHandle) {
            return res.redirect('/select-server');
        }
        res.redirect('/login');
    });

    app.get('/login', (req, res) => {
        if (req.session.userHandle) {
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
        if (user.registrationMethod && String(user.registrationMethod).startsWith('oauth:')) {
            return res.status(403).json({
                success: false,
                message: '该账户为第三方登录账户，请通过相应的第三方登录入口登录',
            });
        }

        // 与本地保存的 scrypt 哈希做常数时间比较（旧数据里的明文密码已在启动时迁移成哈希）
        if (!verifyPassword(password, user.password)) {
            return res.status(401).json({ success: false, message: '用户不存在或密码错误' });
        }

        req.session.userHandle = user.handle;
        // 还没选服的用户：暂存刚验证过的明文密码，选服时用它远程注册
        if (user.registrationStatus !== 'active') {
            stashPendingPassword(req, user.handle, password);
        }
        res.json({ success: true, redirectUrl: '/select-server' });
    });

    app.get('/register', (_req, res) => {
        sendRegisterPage(res);
    });

    app.get('/select-server', (req, res) => {
        // 允许已登录用户或正在注册流程中的用户
        if (!req.session.userHandle && !req.session.pendingUserHandle) {
            return res.redirect('/login');
        }
        res.sendFile(selectServerHtmlPath);
    });

    app.post('/register', async (req, res) => {
        try {
            const { handle, name, password, inviteCode, email, emailCode } = sanitizeInput(req.body ?? {});

            // 标准化用户名
            const normalizedHandle = normalizeHandle(handle);

            // 获取客户端 IP
            const clientIp = getClientIp(req);

            // 检查是否有可用服务器
            const activeServers = dataStore.getActiveServers().filter(s => !s.registrationPaused);
            if (!activeServers.length) {
                return res.status(503).json({
                    success: false,
                    message: '暂无可用服务器，请稍后再试',
                });
            }

            // IP 注册限制检查
            if (ipLimitReached(clientIp)) {
                return res.status(403).json({
                    success: false,
                    message: IP_LIMIT_MESSAGE,
                });
            }

            // 本地重复检查 - 提供更友好的提示
            const existingUser = dataStore.getUserByHandle(normalizedHandle);
            if (existingUser) {
                const methodText = existingUser.registrationMethod === 'manual' 
                    ? '手动注册' 
                    : existingUser.registrationMethod.startsWith('oauth:')
                        ? `${existingUser.registrationMethod.replace('oauth:', '').toUpperCase()} 一键注册`
                        : '其他方式';

                return res.status(409).json({
                    success: false,
                    message: `该用户名已被注册（注册方式：${methodText}，注册时间：${new Date(existingUser.registeredAt).toLocaleString('zh-CN')}）`,
                });
            }

            // 邀请码只校验、不扣次数，放在邮箱验证码之前，避免邀请码无效时白白消耗验证码
            const invite = checkSubmittedInviteCode(inviteCode);
            if (invite.error) {
                return res.status(400).json({
                    success: false,
                    message: invite.error,
                });
            }

            // 邮箱验证
            let verifiedEmail = null;
            if (config.requireEmailVerification) {
                if (!email || typeof email !== 'string' || !email.trim()) {
                    return res.status(400).json({
                        success: false,
                        message: '邮箱地址不能为空',
                    });
                }

                // 验证邮箱格式
                const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                if (!emailRegex.test(email.trim())) {
                    return res.status(400).json({
                        success: false,
                        message: '邮箱格式不正确',
                    });
                }

                // 检查邮箱是否已被使用
                if (dataStore.isEmailUsed(email)) {
                    return res.status(409).json({
                        success: false,
                        message: '该邮箱已被注册，请使用其他邮箱或直接登录',
                    });
                }

                // 验证邮箱验证码
                if (!emailCode || typeof emailCode !== 'string' || !emailCode.trim()) {
                    return res.status(400).json({
                        success: false,
                        message: '邮箱验证码不能为空',
                    });
                }

                const verification = emailService.verifyCode(email.trim(), emailCode.trim());
                if (!verification.valid) {
                    return res.status(400).json({
                        success: false,
                        message: verification.message || '验证码无效',
                    });
                }

                verifiedEmail = email.trim().toLowerCase();
            }

            // 没有提供密码时由系统生成随机密码，只在本次响应里返回一次
            const generatedPassword = password ? null : generatePassword();
            const finalPassword = password || generatedPassword;

            // 仅在本地创建用户记录，标记为 pending_selection；建档成功后才扣减邀请码
            const recorded = recordUserConsumingInviteCode({
                handle: normalizedHandle,
                name: name.trim(),
                password: hashPassword(finalPassword), // 本地只保存哈希；明文暂存在会话里，用于选服后的远程注册
                ip: clientIp,
                email: verifiedEmail, // 存储验证后的邮箱
                inviteCode: invite.code,
                registrationMethod: 'manual',
                registrationStatus: 'pending_selection'
            });
            if (recorded.error) {
                return res.status(400).json({
                    success: false,
                    message: recorded.error,
                });
            }
            const newUser = recorded.user;

            const timestamp = new Date().toISOString();
            console.info(`[注册审计] 时间 ${timestamp}，IP ${clientIp}，用户名 ${newUser.handle}，邮箱 ${verifiedEmail || '无'}，本地创建成功，等待选服`);

            // 设置 session，用于后续选服
            req.session.pendingUserHandle = newUser.handle;
            stashPendingPassword(req, newUser.handle, finalPassword);

            res.status(201).json({
                success: true,
                handle: newUser.handle,
                ...(generatedPassword ? { generatedPassword } : {}),
                redirectUrl: '/select-server',
                message: '账号创建成功，请选择服务器',
            });
        } catch (error) {
            const status = deriveStatus(error);
            console.error('注册请求失败：', error);
            res.status(status).json({
                success: false,
                message: error.message ?? '发生未知错误，请稍后再试。',
            });
        }
    });

    // 获取可用服务器列表（给用户选服用）
    app.get('/api/servers/available', (req, res) => {
        try {
            const handle = req.session.userHandle || req.session.pendingUserHandle;
            const user = handle ? dataStore.getUserByHandle(handle) : null;
            const isRegistered = user && user.registrationStatus === 'active';

            const allUsers = dataStore.getUsers();
            const allServers = dataStore.getActiveServers();

            // 对于已注册用户，显示所有服务器（包括暂停注册的），但标记暂停状态
            // 对于未注册用户，只显示未暂停注册的服务器
            const filteredServers = isRegistered 
                ? allServers  // 已注册用户可以看到所有服务器
                : allServers.filter(s => !s.registrationPaused);  // 未注册用户只能看到未暂停的服务器

            const servers = filteredServers.map(s => {
                // 兼容旧数据：旧用户记录里的 serverId 或 server.id 可能是字符串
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
        const handle = req.session.userHandle || req.session.pendingUserHandle;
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
        const generatedPassword = safeUser.registrationStatus !== 'active'
            ? takePasswordToShow(req, user.handle)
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

    // 绑定服务器并远程注册
    app.post('/api/users/bind-server', async (req, res) => {
        const { serverId } = req.body;
        const handle = req.session.userHandle || req.session.pendingUserHandle;
        if (!handle) {
            return res.status(401).json({ success: false, message: '会话已过期，请重新注册或登录' });
        }
        if (!serverId) {
            return res.status(400).json({ success: false, message: '请选择一个服务器' });
        }

        try {
            const user = dataStore.getUserByHandle(handle);
            if (!user) {
                return res.status(404).json({ success: false, message: '用户不存在' });
            }

            if (user.registrationStatus === 'active') {
                 return res.status(400).json({ success: false, message: '该用户已激活' });
            }

            const server = dataStore.getServerById(serverId);
            if (!server || !server.isActive) {
                return res.status(404).json({ success: false, message: '服务器不存在或不可用' });
            }

            // 检查服务器是否暂停注册
            if (server.registrationPaused === true) {
                return res.status(403).json({ success: false, message: '该服务器已暂停注册，无法绑定新用户' });
            }

            // 远程注册需要明文密码，它只暂存在注册时的会话里。会话过期后：
            // 手动用户需要重新设置密码，OAuth 用户需要重新走一遍 OAuth（会重新生成密码）。
            let remotePassword = getPendingPassword(req, user.handle)?.password;
            let passwordReset = false;
            if (!remotePassword) {
                if (String(user.registrationMethod ?? '').startsWith('oauth:')) {
                    return res.status(409).json({
                        success: false,
                        needsOAuth: true,
                        message: '会话已过期，请重新通过第三方登录完成注册',
                    });
                }
                const newPassword = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
                if (!newPassword) {
                    return res.status(409).json({
                        success: false,
                        needsPassword: true,
                        message: '会话已过期，请重新设置密码后再选择服务器',
                    });
                }
                if (newPassword.length > 128) {
                    return res.status(400).json({ success: false, message: '密码过长（最多 128 个字符）' });
                }
                remotePassword = newPassword;
                passwordReset = true;
            }

            // 初始化客户端连接目标服务器
            const client = createSillyTavernClient(server);

            // 远程注册（包含邮箱信息）
            await client.registerUser({
                handle: user.handle,
                name: user.name,
                password: remotePassword,
                email: user.email // 将邮箱上传到酒馆
            });

            // 更新本地状态；重新设置过密码时，本地哈希一并更新
            dataStore.updateUser(handle, {
                serverId: server.id,
                registrationStatus: 'active',
                ...(passwordReset ? { password: hashPassword(remotePassword) } : {}),
            });

            // 清除 pending 状态和暂存的明文密码，确保登录状态
            delete req.session.pendingUserHandle;
            clearPendingPassword(req);
            req.session.userHandle = handle;

            res.json({
                success: true,
                loginUrl: `${server.url}/login`, // 返回该服务器的登录地址
                message: '注册成功！'
            });

        } catch (error) {
            console.error('绑定服务器失败:', error);
            res.status(500).json({ success: false, message: `注册失败: ${error.message}` });
        }
    });

    // 下载用户备份（通过 SillyTavern API）
    app.post('/api/users/backup-download', async (req, res) => {
        try {
            const handle = req.session.userHandle || req.session.pendingUserHandle;
            if (!handle) {
                return res.status(401).json({ success: false, message: '会话已过期，请重新登录' });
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
            const handle = req.session.userHandle || req.session.pendingUserHandle;
            if (!handle) {
                await appendLog(formatLogLine('WARN', { action: 'backup-apply', reason: 'no-session', ip: clientIp }));
                return [401, { success: false, message: '会话已过期，请重新登录' }];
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
                return [400, { success: false, message: '用户标识无效' }];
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
            const { url, state } = oauthService.getAuthUrl(provider, requestBaseUrl);
            // 将 state 和 baseUrl 存储到会话中（回调时需要）
            req.session.oauthState = state;
            req.session.oauthProvider = provider;
            req.session.oauthBaseUrl = requestBaseUrl;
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

        // 验证 state
        if (!req.session.oauthState || req.session.oauthState !== state) {
            return res.status(400).send(`
                <html>
                    <head><title>OAuth 验证失败</title></head>
                    <body>
                        <h1>OAuth 验证失败</h1>
                        <p>State 验证失败，请重试。</p>
                        <a href="/">返回注册页面</a>
                    </body>
                </html>
            `);
        }

        if (!code) {
            return res.status(400).send(`
                <html>
                    <head><title>OAuth 授权失败</title></head>
                    <body>
                        <h1>OAuth 授权失败</h1>
                        <p>未收到授权码，请重试。</p>
                        <a href="/">返回注册页面</a>
                    </body>
                </html>
            `);
        }

        try {
            // 获取回调时使用的基础 URL（优先使用会话中保存的，否则从请求中获取）
            const requestBaseUrl = req.session.oauthBaseUrl || getRequestBaseUrl(req);

            // 交换授权码获取访问令牌
            const accessToken = await oauthService.exchangeCode(provider, code, requestBaseUrl);

            // 获取用户信息
            const userInfo = await oauthService.getUserInfo(provider, accessToken);

            // 按"提供商 + 提供商用户 ID"认人，不按用户名；新用户的用户名被占用时追加后缀
            const oauthId = String(userInfo.id);
            const identity = resolveOAuthIdentity(dataStore, { provider, oauthId, username: userInfo.username });
            const handle = identity.newHandle;
            const displayName = userInfo.displayName || userInfo.username || `用户_${userInfo.id.slice(0, 8)}`;

            // 获取客户端 IP（用于 IP 限制检查）
            const clientIp = getClientIp(req);

            // 无论当前是否需要邀请码，都先检查本地是否已有绑定该第三方账号的用户
            const existingUser = identity.user;
            if (existingUser) {
                // 已注册用户：直接登录（走本地 session），不再重复注册或再次填写邀请码
                req.session.userHandle = existingUser.handle;

                if (existingUser.registrationStatus !== 'active') {
                    regeneratePendingPassword(req, existingUser);
                }

                // 清除 OAuth 相关临时状态
                delete req.session.oauthState;
                delete req.session.oauthProvider;
                delete req.session.oauthBaseUrl;

                return res.redirect('/select-server');
            }

            // 检查是否有可用服务器
            {
                const activeServers = dataStore.getActiveServers().filter(s => !s.registrationPaused);
                if (!activeServers.length) {
                    delete req.session.oauthState;
                    delete req.session.oauthProvider;
                    delete req.session.oauthBaseUrl;
                    return res.status(503).send(`
                        <html>
                            <head><title>暂无可用服务器</title></head>
                            <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                                <h1>⚠️ 暂无可用服务器</h1>
                                <p>暂无可用服务器，请稍后再试。</p>
                                <a href="/" style="color: #667eea;">返回首页</a>
                            </body>
                        </html>
                    `);
                }
            }

            // IP 注册限制检查（新用户才检查）
            if (ipLimitReached(clientIp)) {
                // 清除 OAuth 状态
                delete req.session.oauthState;
                delete req.session.oauthProvider;
                delete req.session.oauthBaseUrl;

                return res.status(403).send(`
                    <html>
                        <head><title>注册限制</title></head>
                        <body style="font-family: sans-serif; text-align: center; padding: 50px;">
                            <h1>⚠️ 注册受限</h1>
                            <p>${IP_LIMIT_MESSAGE}。</p>
                            <a href="/login" style="color: #667eea;">返回登录</a>
                        </body>
                    </html>
                `);
            }

            // 如果启用了邀请码或邮箱验证，跳转到验证页面（首次注册才会到这里）
            if (config.requireInviteCode || config.requireEmailVerification) {
                // 将用户信息存入 session
                req.session.oauthPendingUser = {
                    username: userInfo.username,
                    displayName,
                    provider,
                    oauthId,
                    ip: clientIp,
                };

                // 清除 OAuth 状态
                delete req.session.oauthState;
                delete req.session.oauthProvider;
                delete req.session.oauthBaseUrl;

                // 跳转到验证页面（邀请码 + 邮箱验证）
                return res.redirect('/oauth/invite');
            }

            // 创建新用户 (本地)，由系统生成随机密码
            const generatedPassword = generatePassword();

            const newUser = dataStore.recordUser({
                handle: handle,
                name: displayName,
                password: hashPassword(generatedPassword),
                ip: clientIp,
                email: null, // OAuth 流程不强制要求邮箱
                inviteCode: null,
                registrationMethod: `oauth:${provider}`,
                oauthProvider: provider,
                oauthId,
                registrationStatus: 'pending_selection'
            });

            const timestamp = new Date().toISOString();
            console.info(`[OAuth注册审计] 时间 ${timestamp}，IP ${clientIp}，提供商 ${provider}，用户名 ${newUser.handle}`);

            // 清除会话中的 OAuth 数据
            delete req.session.oauthState;
            delete req.session.oauthProvider;
            delete req.session.oauthBaseUrl;

            // 设置 session 用于选服
            req.session.pendingUserHandle = newUser.handle;
            stashPendingPassword(req, newUser.handle, generatedPassword, { showOnSelectServer: true });

            // 跳转到选服页面
            res.redirect('/select-server');

        } catch (error) {
            console.error(`OAuth 回调处理失败 (${provider}):`, error);

            // 清除会话
            delete req.session.oauthState;
            delete req.session.oauthProvider;
            delete req.session.oauthBaseUrl;

            const errorMessage = error.message || '注册失败，请稍后再试';
            const safeErrorMessage = String(errorMessage)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
            res.status(500).send(`注册失败: ${safeErrorMessage}`);
        }
    });

    // OAuth 邀请码验证页面
    app.get('/oauth/invite', (req, res) => {
        if (!req.session.oauthPendingUser) {
            return res.redirect('/');
        }
        res.sendFile(path.join(publicDir, 'oauth-invite.html'));
    });

    // OAuth 邀请码/邮箱验证 API
    app.post('/oauth/invite', async (req, res) => {
        // 升级前暂存的待注册信息没有提供商用户 ID，无法认人，需要重新走一遍 OAuth
        if (req.session.oauthPendingUser && !req.session.oauthPendingUser.oauthId) {
            delete req.session.oauthPendingUser;
        }
        if (!req.session.oauthPendingUser) {
            return res.status(400).json({
                success: false,
                message: '会话已过期，请重新登录',
            });
        }

        // 检查是否已注册：同样按"提供商 + 提供商用户 ID"认人。已注册的用户与 OAuth 回调里一样直接登录，
        // 不再要求邀请码和邮箱验证。新用户的用户名在提交时重新生成，避免暂存期间被别人占用
        const { username, provider, oauthId } = req.session.oauthPendingUser;
        const identity = resolveOAuthIdentity(dataStore, { provider, oauthId, username });
        if (identity.user) {
            const existingUser = identity.user;
            delete req.session.oauthPendingUser;
            req.session.userHandle = existingUser.handle;
            if (existingUser.registrationStatus !== 'active') {
                regeneratePendingPassword(req, existingUser);
            }

            return res.json({
                success: false,
                isAlreadyRegistered: true,
                handle: existingUser.handle,
                loginUrl: '/select-server',
                message: '该账号已完成注册，正在为您直接登录',
            });
        }

        // 回调时检查过 IP，但同一 IP 可能有多个第三方账号同时停在验证页，建档前重新检查
        const clientIp = req.session.oauthPendingUser.ip || getClientIp(req);
        if (ipLimitReached(clientIp)) {
            delete req.session.oauthPendingUser;
            return res.status(403).json({
                success: false,
                message: IP_LIMIT_MESSAGE,
            });
        }

        const { inviteCode, email, emailCode } = req.body ?? {};

        // 邀请码只校验、不扣次数，放在邮箱验证码之前，避免邀请码无效时白白消耗验证码
        const invite = checkSubmittedInviteCode(inviteCode);
        if (invite.error) {
            return res.status(400).json({
                success: false,
                message: invite.error,
            });
        }

        // 邮箱验证
        let verifiedEmail = null;
        if (config.requireEmailVerification) {
            if (!email || typeof email !== 'string' || !email.trim()) {
                return res.status(400).json({
                    success: false,
                    message: '邮箱地址不能为空',
                });
            }

            // 验证邮箱格式
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (!emailRegex.test(email.trim())) {
                return res.status(400).json({
                    success: false,
                    message: '邮箱格式不正确',
                });
            }

            // 检查邮箱是否已被使用
            if (dataStore.isEmailUsed(email)) {
                return res.status(409).json({
                    success: false,
                    message: '该邮箱已被注册，请使用其他邮箱或直接登录',
                });
            }

            // 验证邮箱验证码
            if (!emailCode || typeof emailCode !== 'string' || !emailCode.trim()) {
                return res.status(400).json({
                    success: false,
                    message: '邮箱验证码不能为空',
                });
            }

            const verification = emailService.verifyCode(email.trim(), emailCode.trim());
            if (!verification.valid) {
                return res.status(400).json({
                    success: false,
                    message: verification.message || '验证码无效',
                });
            }

            verifiedEmail = email.trim().toLowerCase();
        }

        // 检查是否有可用服务器
        const activeServersForOAuth = dataStore.getActiveServers().filter(s => !s.registrationPaused);
        if (!activeServersForOAuth.length) {
            return res.status(503).json({
                success: false,
                message: '暂无可用服务器，请稍后再试',
            });
        }

        try {
            const { displayName } = req.session.oauthPendingUser;
            const handle = identity.newHandle;

            // 创建新用户 (本地)，由系统生成随机密码
            const generatedPassword = generatePassword();

            // 本地建档成功后才扣减邀请码
            const recorded = recordUserConsumingInviteCode({
                handle: handle,
                name: displayName,
                password: hashPassword(generatedPassword),
                ip: clientIp,
                email: verifiedEmail,
                inviteCode: invite.code,
                registrationMethod: `oauth:${provider}`,
                oauthProvider: provider,
                oauthId,
                registrationStatus: 'pending_selection'
            });
            if (recorded.error) {
                return res.status(400).json({
                    success: false,
                    message: recorded.error,
                });
            }
            const newUser = recorded.user;

            const timestamp = new Date().toISOString();
            console.info(`[OAuth注册审计] 时间 ${timestamp}，IP ${clientIp}，提供商 ${provider}，用户名 ${newUser.handle}，邮箱 ${verifiedEmail || '无'}，邀请码 ${invite.code || '无'}`);

            // 清除会话中的待注册用户信息
            delete req.session.oauthPendingUser;

            // 设置 session 用于选服
            req.session.pendingUserHandle = newUser.handle;
            stashPendingPassword(req, newUser.handle, generatedPassword);

            // 返回用户名、随机密码和后续跳转地址，便于前端在成功弹窗中正确展示
            res.json({
                success: true,
                handle: newUser.handle,
                generatedPassword,
                // OAuth 流程下此时用户尚未绑定具体 SillyTavern 服务器，
                // 先跳转到本系统的选服页面，由用户选择服务器后再完成远程注册。
                loginUrl: '/select-server',
                redirectUrl: '/select-server',
            });

        } catch (error) {
            console.error(`OAuth 用户创建失败:`, error);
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
            providers.push({ id: 'github', name: 'GitHub', icon: 'github' });
        }

        // 检查 Discord OAuth 是否启用且配置完整
        if (config.oauthEnabled?.discord && config.DISCORD_CLIENT_ID && config.DISCORD_CLIENT_SECRET) {
            providers.push({ id: 'discord', name: 'Discord', icon: 'discord' });
        }

        // 检查 Linux.do OAuth 是否启用且配置完整
        if (config.oauthEnabled?.linuxdo && config.LINUXDO_CLIENT_ID && config.LINUXDO_CLIENT_SECRET) {
            providers.push({ id: 'linuxdo', name: 'Linux.do', icon: 'linuxdo' });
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
                                registrationStatus: existing.registrationStatus || 'active',
                                syncedAt: new Date(clock.now()).toISOString(),
                                remoteCreatedAt: remote.created ?? existing.remoteCreatedAt,
                            });
                            summary.updated += 1;
                        } else {
                            dataStore.recordUser({
                                handle,
                                name: remote.name || handle,
                                registrationMethod: 'synced',
                                registrationStatus: 'active',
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

function sanitizeInput(payload) {
    const handle = typeof payload.handle === 'string' ? payload.handle.trim() : '';
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    const password = typeof payload.password === 'string' ? payload.password.trim() : '';
    const inviteCode = typeof payload.inviteCode === 'string' ? payload.inviteCode.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim() : '';
    const emailCode = typeof payload.emailCode === 'string' ? payload.emailCode.trim() : '';

    if (!handle) {
        throw new Error('用户标识不能为空');
    }

    if (!name) {
        throw new Error('显示名称不能为空');
    }

    if (handle.length > 64) {
        throw new Error('用户标识过长（最多 64 个字符）');
    }

    if (name.length > 64) {
        throw new Error('显示名称过长（最多 64 个字符）');
    }

    // 密码可以为空（将由系统生成随机密码）
    if (password && password.length > 128) {
        throw new Error('密码过长（最多 128 个字符）');
    }

    // 邀请码可以为空（如果未启用邀请码功能）
    if (inviteCode && inviteCode.length > 32) {
        throw new Error('邀请码过长（最多 32 个字符）');
    }

    // 邮箱验证
    if (email && email.length > 256) {
        throw new Error('邮箱地址过长（最多 256 个字符）');
    }

    // 邮箱验证码
    if (emailCode && emailCode.length > 10) {
        throw new Error('验证码格式不正确');
    }

    return {
        handle,
        name,
        password,
        inviteCode,
        email,
        emailCode,
    };
}

function deriveStatus(error) {
    if (!error?.message) {
        return 500;
    }

    if (error.message.includes('必填') || error.message.includes('不能为空') || error.message.includes('Missing required')) {
        return 400;
    }

    if (error.message.includes('已存在')) {
        return 409;
    }

    if (error.message.includes('管理员登录失败') || error.message.includes('管理员账户')) {
        return 502;
    }

    if (error.message.includes('CSRF') || error.message.includes('会话 Cookie')) {
        return 502;
    }

    return 500;
}
