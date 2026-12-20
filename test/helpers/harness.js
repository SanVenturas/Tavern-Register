import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import {
    createFakeClock,
    createFakeEmailService,
    createFakeOAuthService,
    createFakeSillyTavern,
} from './fakes.js';

export const ADMIN_PASSWORD = 'test-admin-password';

/**
 * 启动一个使用临时数据目录和假依赖的应用实例，监听随机端口。
 * 返回 close()，测试结束时调用以关闭服务并删除临时目录。
 */
export async function startTestApp({ env = {} } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-test-'));
    const config = loadConfig({
        ADMIN_PANEL_PASSWORD: ADMIN_PASSWORD,
        SESSION_SECRET: 'test-session-secret',
        DATA_DIR: dataDir,
        ...env,
    });

    const sillyTavern = createFakeSillyTavern();
    const oauth = createFakeOAuthService();
    const email = createFakeEmailService();
    const clock = createFakeClock();

    const app = createApp({
        config,
        createSillyTavernClient: sillyTavern.factory,
        oauthService: oauth,
        emailService: email,
        clock,
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    return {
        baseUrl,
        dataDir,
        sillyTavern,
        oauth,
        email,
        clock,
        /** 新建一个带独立 Cookie 的浏览器会话 */
        newSession: () => createSession(baseUrl),
        async close() {
            await new Promise((resolve) => server.close(resolve));
            fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

/**
 * 一个维护 Cookie 的 HTTP 会话，不自动跟随重定向。
 */
function createSession(baseUrl) {
    const cookies = new Map();

    async function request(method, pathname, { json, headers = {} } = {}) {
        const finalHeaders = { ...headers };
        if (cookies.size) {
            finalHeaders.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        }
        let body;
        if (json !== undefined) {
            finalHeaders['content-type'] = 'application/json';
            body = JSON.stringify(json);
        }
        const res = await fetch(baseUrl + pathname, {
            method,
            headers: finalHeaders,
            body,
            redirect: 'manual',
        });
        for (const line of res.headers.getSetCookie()) {
            const [pair] = line.split(';');
            const index = pair.indexOf('=');
            cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
        }
        const text = await res.text();
        let data = null;
        try {
            data = JSON.parse(text);
        } catch {
            // 非 JSON 响应（HTML 页面、重定向）
        }
        return { status: res.status, headers: res.headers, text, data };
    }

    return {
        get: (pathname, options) => request('GET', pathname, options),
        post: (pathname, json, options) => request('POST', pathname, { ...options, json }),
        put: (pathname, json, options) => request('PUT', pathname, { ...options, json }),
        delete: (pathname, options) => request('DELETE', pathname, options),
    };
}

/**
 * 以管理员身份登录，返回已登录的会话。
 */
export async function loginAsAdmin(testApp) {
    const admin = testApp.newSession();
    const res = await admin.post('/api/admin/login', { password: ADMIN_PASSWORD });
    if (res.status !== 200) {
        throw new Error(`管理员登录失败: ${res.status} ${res.text}`);
    }
    return admin;
}

/**
 * 通过管理员接口添加一台服务器，返回服务器记录。
 */
export async function addServer(testApp, overrides = {}) {
    const admin = await loginAsAdmin(testApp);
    const res = await admin.post('/api/admin/servers', {
        name: 'Test Server',
        url: 'http://sillytavern.test:8000',
        admin_username: 'st-admin',
        admin_password: 'st-admin-password',
        ...overrides,
    });
    if (res.status !== 200) {
        throw new Error(`添加服务器失败: ${res.status} ${res.text}`);
    }
    return res.data.server;
}

/**
 * 用假 OAuth 服务走一遍授权 → 回调。
 * 返回回调响应和所用的会话（默认新建一个会话）。
 * @param {object} oauthUser 假 OAuth 服务返回的用户信息：{ id, username, displayName }
 */
export async function oauthLogin(testApp, provider, oauthUser, session = testApp.newSession()) {
    testApp.oauth.setNextUser(oauthUser);
    const auth = await session.get(`/oauth/auth/${provider}`);
    if (auth.status !== 302) {
        throw new Error(`OAuth 授权跳转失败: ${auth.status} ${auth.text}`);
    }
    const state = new URL(auth.headers.get('location')).searchParams.get('state');
    const callback = await session.get(`/oauth/callback/${provider}?code=fake-code&state=${state}`);
    return { session, callback };
}

/**
 * 当前会话所在的账号用户名；未登录时为 null。
 */
export async function currentHandle(session) {
    const res = await session.get('/api/user/status');
    return res.status === 200 ? res.data.handle : null;
}

/**
 * 写入旧版本留下的用户记录，用于测试升级后的数据迁移。
 * 只用于构造"升级前就存在"的数据；测试结果仍然通过 HTTP 观察。
 */
export function seedLegacyUsers(testApp, users) {
    const records = users.map((user, index) => ({
        id: index + 1,
        name: user.handle,
        registeredAt: '2025-01-01T00:00:00.000Z',
        registrationStatus: 'active',
        serverId: null,
        ...user,
    }));
    fs.writeFileSync(path.join(testApp.dataDir, 'users.json'), JSON.stringify(records, null, 2));
}
