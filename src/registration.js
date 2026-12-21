/**
 * 注册 module：建档的全部规则（输入整理、建档闸门、写入账号、审计日志）都在这里。
 * 不接收请求对象，也不读写会话：需要存进会话的数据通过返回值带出，由路由交给会话 module。
 * 用词见 GLOSSARY.md。
 *
 * 建档相关的操作都是同步的：数据存储是同步读写，闸门检查和写入账号之间没有 await，
 * 不会被别的请求插进来。邀请码扣减失败的撤销是给数据文件被其他进程改动时兜底的。
 */

import { normalizeHandle } from './sillyTavernClient.js';
import { generatePassword, hashPassword } from './passwords.js';
import { findOrLinkOAuthUser, isOAuthUser, oauthFields, oauthProviderOf } from './oauthIdentity.js';
import { AccountStatus, isProvisioned } from './accountStatus.js';

/** 业务失败的原因（固定枚举）。路由按它映射状态码，不再匹配报错文案 */
export const FailureReason = Object.freeze({
    INVALID_INPUT: 'invalid_input',
    NO_OPEN_SERVER: 'no_open_server',
    IP_LIMIT_REACHED: 'ip_limit_reached',
    /** 附带 existingAccount: { registrationMethod, registeredAt } */
    HANDLE_TAKEN: 'handle_taken',
    INVALID_INVITE_CODE: 'invalid_invite_code',
    INVALID_EMAIL: 'invalid_email',
    EMAIL_TAKEN: 'email_taken',
    WRONG_EMAIL_CODE: 'wrong_email_code',
    INVITE_CODE_CONSUME_FAILED: 'invite_code_consume_failed',
    // ---- 第三方身份 ----
    /** 会话里暂存的补交凭证数据没有了（过期或升级前的旧数据） */
    CREDENTIALS_SUBMISSION_EXPIRED: 'credentials_submission_expired',
    // ---- 选服 ----
    ALREADY_PROVISIONED: 'already_provisioned',
    /** 服务器不存在或已停用 */
    SERVER_UNAVAILABLE: 'server_unavailable',
    SERVER_REGISTRATION_PAUSED: 'server_registration_paused',
    /** 会话里没有暂存密码的手动建档账号，需要重设密码 */
    NEEDS_PASSWORD: 'needs_password',
    /** 会话里没有暂存密码的第三方登录账号，需要重走第三方登录（会重新生成密码） */
    NEEDS_OAUTH: 'needs_oauth',
    /** SillyTavern 开号失败；message 里附带 SillyTavern 给的原因 */
    SERVER_REGISTER_FAILED: 'server_register_failed',
});

/** 第三方身份进入、补交凭证建档成功时的结果种类 */
export const EntryOutcome = Object.freeze({
    /** 第三方身份已有账号，直接登录 */
    SIGNED_IN: 'signed_in',
    /** 系统要求注册凭证，需要先补交凭证 */
    NEEDS_CREDENTIALS: 'needs_credentials',
    /** 刚建档 */
    REGISTERED: 'registered',
});

/** 系统不要求注册凭证时，第三方身份直接建档用的空凭证 */
const NO_CREDENTIALS = Object.freeze({ inviteCode: null, email: null, emailCode: null });

/** 邮箱格式（建档和发送验证码共用） */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 各输入字段的长度上限（去掉首尾空格之后） */
const MAX_LENGTH = {
    handle: 64,
    name: 64,
    password: 128,
    inviteCode: 32,
    email: 256,
    emailCode: 10,
};

const TOO_LONG_MESSAGE = {
    handle: '用户标识过长（最多 64 个字符）',
    name: '显示名称过长（最多 64 个字符）',
    password: '密码过长（最多 128 个字符）',
    inviteCode: '邀请码过长（最多 32 个字符）',
    email: '邮箱地址过长（最多 256 个字符）',
    emailCode: '验证码格式不正确',
};

/**
 * @param {object} deps
 * @param {import('./dataStore.js').DataStore} deps.dataStore
 * @param {import('./inviteCodeService.js').InviteCodeService} deps.inviteCodeService
 * @param {{ verifyCode: (email: string, code: string) => { valid: boolean, message?: string } }} deps.emailService
 * @param {(server: object) => any} deps.createSillyTavernClient
 * @param {{ now: () => number }} deps.clock
 * @param {ReturnType<import('./config.js').loadConfig>} deps.config
 */
export function createRegistration({ dataStore, inviteCodeService, emailService, createSillyTavernClient, clock, config }) {
    /**
     * 整理注册凭证字段：去掉首尾空格、检查长度上限，邀请码转大写、邮箱转小写。
     * 没开启邀请码或邮箱验证时忽略对应字段，结果里为 null，不会被保存。
     */
    function normalizeCredentials(fields) {
        const submitted = {};
        if (config.requireInviteCode) {
            submitted.inviteCode = text(fields.inviteCode);
        }
        if (config.requireEmailVerification) {
            submitted.email = text(fields.email);
            submitted.emailCode = text(fields.emailCode);
        }
        const tooLong = firstTooLong(submitted);
        if (tooLong) {
            return tooLong;
        }
        return {
            ok: true,
            credentials: {
                inviteCode: submitted.inviteCode?.toUpperCase() ?? null,
                email: submitted.email?.toLowerCase() ?? null,
                emailCode: submitted.emailCode ?? null,
            },
        };
    }

    // ---- 建档闸门：三个入口共用，按 1 → 6 的顺序执行；通过时返回 null，否则返回失败结果 ----

    /** 闸门 1：至少有一台服务器开放注册 */
    function checkOpenServer() {
        const open = dataStore.getActiveServers().some(s => !s.registrationPaused);
        return open ? null : failure(FailureReason.NO_OPEN_SERVER, '暂无可用服务器，请稍后再试');
    }

    /** 闸门 2：开启 IP 限制时，该 IP 还没用掉注册名额（待选服的账号也算） */
    function checkIpQuota(ip) {
        if (config.enableIpLimit && dataStore.hasIpRegistered(ip)) {
            return failure(FailureReason.IP_LIMIT_REACHED, '您的 IP 地址已注册过账号，每个 IP 只能注册一次');
        }
        return null;
    }

    /** 闸门 3：用户名未被占用（只有手动建档需要；第三方身份建档会自动加数字后缀） */
    function checkHandleAvailable(handle) {
        const existing = dataStore.getUserByHandle(handle);
        if (!existing) {
            return null;
        }
        const registeredAt = new Date(existing.registeredAt).toLocaleString('zh-CN');
        return failure(
            FailureReason.HANDLE_TAKEN,
            `该用户名已被注册（注册方式：${registrationMethodText(existing)}，注册时间：${registeredAt}）`,
            { existingAccount: { registrationMethod: existing.registrationMethod, registeredAt: existing.registeredAt } },
        );
    }

    /** 闸门 4：开启邀请码时，邀请码有效（只校验，不扣次数） */
    function checkInviteCode({ inviteCode }) {
        if (!config.requireInviteCode) {
            return null;
        }
        if (!inviteCode) {
            return failure(FailureReason.INVALID_INVITE_CODE, '邀请码不能为空');
        }
        const check = inviteCodeService.validate(inviteCode);
        return check.valid ? null : failure(FailureReason.INVALID_INVITE_CODE, check.message);
    }

    /** 闸门 5：开启邮箱验证时，邮箱可用且验证码正确。验证码正确时会被消耗，所以排在所有只读检查之后 */
    function checkEmail({ email, emailCode }) {
        if (!config.requireEmailVerification) {
            return null;
        }
        if (!email) {
            return failure(FailureReason.INVALID_EMAIL, '邮箱地址不能为空');
        }
        if (!EMAIL_PATTERN.test(email)) {
            return failure(FailureReason.INVALID_EMAIL, '邮箱格式不正确');
        }
        if (dataStore.isEmailUsed(email)) {
            return failure(FailureReason.EMAIL_TAKEN, '该邮箱已被注册，请使用其他邮箱或直接登录');
        }
        if (!emailCode) {
            return failure(FailureReason.WRONG_EMAIL_CODE, '邮箱验证码不能为空');
        }
        const verification = emailService.verifyCode(email, emailCode);
        return verification.valid ? null : failure(FailureReason.WRONG_EMAIL_CODE, verification.message || '验证码无效');
    }

    /**
     * 按顺序跑闸门 1–5，返回第一道没过的失败结果；全部通过时返回 null。
     * handle 只在手动建档时传入（闸门 3）；第三方身份建档的用户名会自动加后缀，不检查占用。
     */
    function checkGates({ ip, handle, credentials }) {
        return checkOpenServer()
            ?? checkIpQuota(ip)
            ?? (handle === undefined ? null : checkHandleAvailable(handle))
            ?? checkInviteCode(credentials)
            ?? checkEmail(credentials);
    }

    /**
     * 闸门 6：写入待选服账号（只存密码哈希），再原子地扣减邀请码；
     * 扣减时邀请码已不可用（例如被并发请求用完）就撤销刚建的档。
     * @param {object} record 账号记录（不含 password、registrationStatus）
     * @param {string} password 明文密码
     * @returns {{ ok: true, account: object } | { ok: false, reason: string, message: string }}
     */
    function createAccount(record, password) {
        const account = dataStore.recordUser({
            ...record,
            password: hashPassword(password),
            registrationStatus: AccountStatus.AWAITING_SELECTION,
        });
        if (record.inviteCode) {
            const consumed = inviteCodeService.consume(record.inviteCode, account.handle);
            if (!consumed.valid) {
                dataStore.deleteUserById(account.id);
                return failure(FailureReason.INVITE_CODE_CONSUME_FAILED, consumed.message);
            }
        }
        return { ok: true, account };
    }

    /**
     * 第三方身份已有账号：直接登录。账号还是待选服时，旧会话里暂存的明文密码已经丢了，
     * 重新生成一个并更新本地哈希，由调用方暂存并在选服页展示一次。
     */
    function signIn(account) {
        if (isProvisioned(account)) {
            return { ok: true, outcome: EntryOutcome.SIGNED_IN, account };
        }
        const password = generatePassword();
        const updated = dataStore.updateUser(account.handle, { password: hashPassword(password) });
        return { ok: true, outcome: EntryOutcome.SIGNED_IN, account: updated, password };
    }

    /**
     * 闸门 6：给第三方身份建档，由系统生成密码。闸门 1–5 由调用方先跑完。
     * @param {{ provider: string, oauthId: string, name: string, ip: string, handle: string }} thirdParty
     * @param {{ inviteCode: string | null, email: string | null }} credentials
     */
    function registerThirdPartyIdentity({ provider, oauthId, name, ip, handle }, credentials) {
        const password = generatePassword();
        const created = createAccount({
            handle,
            name,
            ip,
            email: credentials.email,
            inviteCode: credentials.inviteCode,
            ...oauthFields(provider, oauthId),
        }, password);
        if (!created.ok) {
            return created;
        }
        const { account } = created;
        console.info(`[OAuth注册审计] 时间 ${new Date(clock.now()).toISOString()}，IP ${ip}，提供商 ${provider}，用户名 ${account.handle}，邮箱 ${account.email || '无'}，邀请码 ${account.inviteCode || '无'}`);
        return { ok: true, outcome: EntryOutcome.REGISTERED, account, password };
    }

    /** 整理手动建档的全部输入 */
    function normalizeManualInput(fields) {
        const raw = { handle: text(fields.handle), name: text(fields.name), password: text(fields.password) };
        if (!raw.handle) {
            return failure(FailureReason.INVALID_INPUT, '用户标识不能为空');
        }
        if (!raw.name) {
            return failure(FailureReason.INVALID_INPUT, '显示名称不能为空');
        }
        const tooLong = firstTooLong(raw);
        if (tooLong) {
            return tooLong;
        }
        const normalizedCredentials = normalizeCredentials(fields);
        if (!normalizedCredentials.ok) {
            return normalizedCredentials;
        }
        return {
            ok: true,
            input: { handle: normalizeHandle(raw.handle), name: raw.name, password: raw.password, ...normalizedCredentials.credentials },
        };
    }

    /**
     * 选服开号用的明文密码。它只暂存在建档那次的会话里；会话过期后，
     * 手动建档的账号要重设密码（reset 为 true，开号成功后本地哈希一并更新），
     * 第三方登录的账号要重走第三方登录（那时会重新生成密码）。
     * @returns {{ ok: true, value: string, reset: boolean } | { ok: false, reason: string, message: string }}
     */
    function passwordForServer(account, stashedPassword, newPassword) {
        if (stashedPassword) {
            return { ok: true, value: stashedPassword, reset: false };
        }
        if (isOAuthUser(account)) {
            return failure(FailureReason.NEEDS_OAUTH, '会话已过期，请重新通过第三方登录完成注册');
        }
        const value = text(newPassword);
        if (!value) {
            return failure(FailureReason.NEEDS_PASSWORD, '会话已过期，请重新设置密码后再选择服务器');
        }
        return firstTooLong({ password: value }) ?? { ok: true, value, reset: true };
    }

    return {
        /**
         * 手动建档。
         * @param {object} fields 请求里的原始字段：handle、name、password、inviteCode、email、emailCode
         * @param {string} ip 客户端 IP
         * @returns {{ ok: true, account: object, password: string, passwordGenerated: boolean }
         *   | { ok: false, reason: string, message: string }}
         *   成功时 password 是要交给会话 module 暂存的明文密码；passwordGenerated 表示它由系统生成，
         *   只应在这次建档的响应里返回给用户。
         */
        registerManually(fields, ip) {
            const normalized = normalizeManualInput(fields ?? {});
            if (!normalized.ok) {
                return normalized;
            }
            const { input } = normalized;
            const blocked = checkGates({ ip, handle: input.handle, credentials: input });
            if (blocked) {
                return blocked;
            }
            const passwordGenerated = !input.password;
            const password = input.password || generatePassword();
            const created = createAccount({
                handle: input.handle,
                name: input.name,
                ip,
                email: input.email,
                inviteCode: input.inviteCode,
                registrationMethod: 'manual',
            }, password);
            if (!created.ok) {
                return created;
            }
            const { account } = created;
            console.info(`[注册审计] 时间 ${new Date(clock.now()).toISOString()}，IP ${ip}，用户名 ${account.handle}，邮箱 ${account.email || '无'}，本地创建成功，等待选服`);
            return { ok: true, account, password, passwordGenerated };
        },

        /**
         * 第三方身份进入：按第三方身份（提供商 + 提供商用户 ID）找账号，不按用户名。
         * @param {{ provider: string, oauthId: string | number, username?: string, displayName?: string }} thirdParty
         *   第三方身份，以及第三方那边的用户名和显示名
         * @param {string} ip 客户端 IP
         * @returns {{ ok: true, outcome: 'signed_in', account: object, password?: string }
         *   | { ok: true, outcome: 'needs_credentials', submission: object }
         *   | { ok: true, outcome: 'registered', account: object, password: string }
         *   | { ok: false, reason: string, message: string }}
         *   - signed_in：已有账号，直接登录；账号还是待选服时带上新生成的 password。
         *   - needs_credentials：系统要求注册凭证，submission 是要暂存的补交凭证数据。
         *   - registered：刚建档，password 是系统生成的密码。
         *   带 password 时由调用方暂存，并在选服页展示一次（这个入口没有别的途径把密码交给用户）。
         */
        enterWithThirdPartyIdentity({ provider, oauthId, username, displayName }, ip) {
            const id = String(oauthId);
            const found = findOrLinkOAuthUser(dataStore, { provider, oauthId: id, username });
            if (found.user) {
                return signIn(found.user);
            }
            const name = displayName || username || `用户_${id.slice(0, 8)}`;
            if (config.requireInviteCode || config.requireEmailVerification) {
                // 先查闸门 1–2，免得用户填完注册凭证才发现注册不了；补交时会重新检查全部闸门
                const blocked = checkOpenServer() ?? checkIpQuota(ip);
                if (blocked) {
                    return blocked;
                }
                return {
                    ok: true,
                    outcome: EntryOutcome.NEEDS_CREDENTIALS,
                    submission: { provider, oauthId: id, username, displayName: name, ip },
                };
            }
            const blocked = checkGates({ ip, credentials: NO_CREDENTIALS });
            if (blocked) {
                return blocked;
            }
            return registerThirdPartyIdentity({ provider, oauthId: id, name, ip, handle: found.newHandle }, NO_CREDENTIALS);
        },

        /**
         * 补交凭证建档。先重新按第三方身份找账号（用户可能已在另一个标签页建档），已有账号时按
         * 第三方身份进入的“已有账号”处理；否则重新检查全部闸门（停在补交凭证页期间情况可能已经变了）再建档。
         * 新用户的用户名在这时重新生成，避免暂存期间被别人占用。
         * @param {{ provider: string, oauthId: string, username?: string, displayName: string, ip: string } | null} submission
         *   会话里暂存的补交凭证数据；没有（已失效）时传 null
         * @param {object} fields 请求里的注册凭证字段：inviteCode、email、emailCode
         * @returns {{ ok: true, outcome: 'signed_in', account: object, password?: string }
         *   | { ok: true, outcome: 'registered', account: object, password: string }
         *   | { ok: false, reason: string, message: string }}
         *   signed_in 带 password 时由调用方暂存并在选服页展示一次；registered 的 password 只应在这次响应里返回。
         */
        registerWithSubmittedCredentials(submission, fields) {
            if (!submission) {
                return failure(FailureReason.CREDENTIALS_SUBMISSION_EXPIRED, '会话已过期，请重新登录');
            }
            const { provider, oauthId, username, displayName, ip } = submission;
            const found = findOrLinkOAuthUser(dataStore, { provider, oauthId, username });
            if (found.user) {
                return signIn(found.user);
            }
            const normalized = normalizeCredentials(fields ?? {});
            if (!normalized.ok) {
                return normalized;
            }
            const { credentials } = normalized;
            const blocked = checkGates({ ip, credentials });
            if (blocked) {
                return blocked;
            }
            return registerThirdPartyIdentity({ provider, oauthId, name: displayName, ip, handle: found.newHandle }, credentials);
        },

        /**
         * 选服：在目标服务器上给待选服账号开号，成功后账号记下服务器并变为已开通。
         * 开号失败时账号保持待选服、本地哈希不变，调用方应保留暂存密码，让用户换一台服务器重试。
         *
         * 和建档不同，这是异步操作：要等 SillyTavern 回应。同一账号并发选服（连点两次、两个标签页）
         * 可能在两台服务器上各开一个号，目前没有防护。
         * @param {object} args
         * @param {object} args.account 当前账号的记录
         * @param {number | string} args.serverId 目标服务器 id
         * @param {string} [args.stashedPassword] 会话里暂存的、属于这个账号的明文密码
         * @param {unknown} [args.newPassword] 请求里重新设置的密码；只在没有暂存密码时使用
         * @returns {Promise<{ ok: true, account: object, loginUrl: string }
         *   | { ok: false, reason: string, message: string }>}
         */
        async selectServer({ account, serverId, stashedPassword, newPassword }) {
            if (!serverId) {
                return failure(FailureReason.INVALID_INPUT, '请选择一个服务器');
            }
            if (isProvisioned(account)) {
                return failure(FailureReason.ALREADY_PROVISIONED, '该用户已激活');
            }
            const server = dataStore.getServerById(serverId);
            if (!server || !server.isActive) {
                return failure(FailureReason.SERVER_UNAVAILABLE, '服务器不存在或不可用');
            }
            if (server.registrationPaused === true) {
                return failure(FailureReason.SERVER_REGISTRATION_PAUSED, '该服务器已暂停注册，无法绑定新用户');
            }
            const password = passwordForServer(account, stashedPassword, newPassword);
            if (!password.ok) {
                return password;
            }
            const client = createSillyTavernClient(server);
            try {
                await client.registerUser({
                    handle: account.handle,
                    name: account.name,
                    password: password.value,
                    email: account.email,
                });
            } catch (error) {
                // 远端失败不是本系统的 bug：变成业务失败，账号保持待选服，可以换一台服务器重试
                console.error('选服时在服务器上开号失败:', error);
                return failure(FailureReason.SERVER_REGISTER_FAILED, `注册失败: ${error.message}`);
            }
            const updated = dataStore.updateUser(account.handle, {
                serverId: server.id,
                registrationStatus: AccountStatus.PROVISIONED,
                ...(password.reset ? { password: hashPassword(password.value) } : {}),
            });
            return { ok: true, account: updated, loginUrl: `${server.url}/login` };
        },
    };
}

/** 业务失败的结果 */
function failure(reason, message, details = {}) {
    return { ok: false, reason, message, ...details };
}

/** 用户名被占用时，提示里展示的原账号注册方式 */
function registrationMethodText(user) {
    if (user.registrationMethod === 'manual') {
        return '手动注册';
    }
    const provider = oauthProviderOf(user);
    return provider ? `${provider.toUpperCase()} 一键注册` : '其他方式';
}

/** 第一个超过长度上限的字段对应的失败结果；都没超时返回 null */
function firstTooLong(values) {
    for (const [field, value] of Object.entries(values)) {
        if (value.length > MAX_LENGTH[field]) {
            return failure(FailureReason.INVALID_INPUT, TOO_LONG_MESSAGE[field]);
        }
    }
    return null;
}

/** 请求里的字段：不是字符串时当作空，去掉首尾空格 */
function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}
