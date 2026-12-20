/**
 * 测试用假实现（不使用 mock 框架）。
 * 行为参照 src/sillyTavernClient.js 中真实客户端的返回值和错误。
 */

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
        failConnection(message) {
            failures.connection = message;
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
 * 假的 OAuth 服务：可以指定回调时返回的用户信息。
 */
export function createFakeOAuthService() {
    let nextUser = { id: '1', username: 'oauth-user', displayName: 'OAuth User' };
    return {
        setNextUser(user) {
            nextUser = user;
        },
        getAuthUrl(provider) {
            const state = `state-${provider}`;
            return { url: `https://oauth.example.test/${provider}/authorize?state=${state}`, state };
        },
        async exchangeCode() {
            return 'fake-access-token';
        },
        async getUserInfo() {
            return { ...nextUser };
        },
        getDefaultPassword() {
            return '123456';
        },
    };
}
