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

    const server = await listenOnFetchablePort(app);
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
 * fetch 规范禁止访问的端口（https://fetch.spec.whatwg.org/#port-blocking）。
 * 系统分配的随机端口可能落在其中，fetch 会报 "bad port"。
 */
const FETCH_BLOCKED_PORTS = new Set([
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
    104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
    514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
    1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** 监听随机端口；落在 fetch 禁止的端口上就换一个 */
async function listenOnFetchablePort(app) {
    for (;;) {
        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        if (!FETCH_BLOCKED_PORTS.has(server.address().port)) {
            return server;
        }
        await new Promise((resolve) => server.close(resolve));
    }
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
        patch: (pathname, json, options) => request('PATCH', pathname, { ...options, json }),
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
