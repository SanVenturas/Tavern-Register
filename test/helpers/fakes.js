/**
 * 测试用假实现（不使用 mock 框架）。
 * 行为参照 src/sillyTavernClient.js 中真实客户端的返回值和错误。
 */

import { OAuthService } from '../../src/oauthService.js';

/**
 * 假的 SillyTavern 客户端工厂：记录收到的调用，可以配置失败。
 */
export function createFakeSillyTavern() {
    const calls = [];
    /** @type {Map<string, Set<string>>} 服务器 URL -> 已存在的用户名 */
    const remoteUsers = new Map();
    const failures = {
        connection: null,
    };
    /** 见 holdRegistration */
    let hold = null;

    function usersOf(url) {
        if (!remoteUsers.has(url)) {
            remoteUsers.set(url, new Set());
        }
        return remoteUsers.get(url);
    }

    const factory = (server) => {
        const url = server.url;
        const record = (method, args) => calls.push({ method, serverUrl: url, ...args });
        return {
            async testConnection() {
                record('testConnection', {});
                if (failures.connection) {
                    return { success: false, message: failures.connection };
                }
                return { success: true };
            },
            async registerUser({ handle, name, password, email }) {
                record('registerUser', { handle, name, password, email });
                const wait = hold;
                hold = null;
                await wait?.();
                const users = usersOf(url);
                if (users.has(handle)) {
                    throw new Error('该用户已存在');
                }
                users.add(handle);
                return { handle, name, email };
            },
            async listUsers() {
                record('listUsers', {});
                return [...usersOf(url)].map(handle => ({ handle, name: handle }));
            },
            async deleteUser({ handle, purge }) {
                record('deleteUser', { handle, purge });
                usersOf(url).delete(handle);
            },
            async changePassword({ handle, newPassword }) {
                record('changePassword', { handle, newPassword });
            },
            async disableUser({ handle }) {
                record('disableUser', { handle });
            },
            async enableUser({ handle }) {
                record('enableUser', { handle });
            },
            async downloadBackup({ handle }) {
                record('downloadBackup', { handle });
                throw new Error('假客户端不支持下载备份');
            },
        };
    };

    return {
        factory,
        calls,
        callsTo(method) {
            return calls.filter(c => c.method === method);
        },
        /** 让该服务器上预先存在一个用户，用于模拟"该用户已存在" */
        addExistingUser(url, handle) {
            usersOf(url).add(handle);
        },
        /** 让下一次开号停在半路：started 在开号开始后完成，调用 release 后开号才继续 */
        holdRegistration() {
            const { control, wait } = createHold();
            hold = wait;
            return control;
        },
        failConnection(message) {
            failures.connection = message;
        },
    };
}

/** 让假服务停在半路：wait 由假服务等待，control 交给测试 */
function createHold() {
    let markStarted;
    let release;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const released = new Promise((resolve) => { release = resolve; });
    return {
        control: { started, release },
        wait() {
            markStarted();
            return released;
        },
    };
}

/**
 * 假的时钟：时间只在测试调用 advance 时前进。
 */
export function createFakeClock(start = Date.parse('2026-01-01T00:00:00Z')) {
    let current = start;
    return {
        now: () => current,
        advance(ms) {
            current += ms;
        },
    };
}

/**
 * 假的邮件服务：把发出的验证码交给测试读取。
 */
export function createFakeEmailService() {
    const sent = [];
    const codes = new Map();
    return {
        sent,
        isConfigured: () => true,
        async sendVerificationCode(email) {
            const normalized = email.toLowerCase().trim();
            const code = String(100000 + sent.length);
            codes.set(normalized, code);
            sent.push({ email: normalized, code });
            return { success: true, message: '验证码已发送，请查收邮箱' };
        },
        verifyCode(email, code) {
            const normalized = email.toLowerCase().trim();
            if (codes.get(normalized) !== String(code).trim()) {
                return { valid: false, message: '验证码错误' };
            }
            codes.delete(normalized);
            return { valid: true };
        },
        cleanup() {},
        lastCodeFor(email) {
            const normalized = email.toLowerCase().trim();
            return [...sent].reverse().find(s => s.email === normalized)?.code;
        },
    };
}

/**
 * 假的 OAuth 服务：可以指定回调时返回的用户信息。授权地址用真实的实现生成，不需要联网。
 */
export function createFakeOAuthService() {
    const real = new OAuthService({ GITHUB_CLIENT_ID: 'id', DISCORD_CLIENT_ID: 'id', LINUXDO_CLIENT_ID: 'id' });
    let hold = null;
    let nextUser = { id: '1', username: 'oauth-user', displayName: 'OAuth User' };
    return {
        setNextUser(user) {
            nextUser = user;
        },
        getAuthUrl: (...args) => real.getAuthUrl(...args),
        /** 让下一次交换授权码停在半路，用法同 createFakeSillyTavern 的 holdRegistration */
        holdExchange() {
            const { control, wait } = createHold();
            hold = wait;
            return control;
        },
        async exchangeCode() {
            const wait = hold;
            hold = null;
            await wait?.();
            return 'fake-access-token';
        },
        async getUserInfo() {
            return { ...nextUser };
        },
    };
}
