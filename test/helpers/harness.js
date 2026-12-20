import fs from 'node:fs';
import http from 'node:http';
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
        /**
         * 新建一个带独立 Cookie 的浏览器会话。
         * clientAddress：从本机的哪个地址发出连接（例如 '127.0.0.2'），即服务端看到的对端地址。
         */
        newSession: ({ clientAddress } = {}) => createSession(baseUrl, { clientAddress }),
        async close() {
            await new Promise((resolve) => server.close(resolve));
            fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

/**
 * 一个维护 Cookie 的 HTTP 会话，不自动跟随重定向。
 * 默认用 fetch 发请求；指定 clientAddress 时改用 node:http，以便绑定出口地址。
 */
function createSession(baseUrl, { clientAddress } = {}) {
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
        const res = clientAddress
            ? await requestFromAddress(baseUrl + pathname, { method, headers: finalHeaders, body, localAddress: clientAddress })
            : await fetch(baseUrl + pathname, {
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
 * 用 node:http 从指定的本机地址发请求，返回与 fetch 相同形状的 status / headers / text()。
 */
function requestFromAddress(url, { method, headers, body, localAddress }) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers, localAddress }, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => {
                const responseHeaders = new Headers();
                for (const [name, value] of Object.entries(res.headers)) {
                    for (const item of [].concat(value)) {
                        responseHeaders.append(name, item);
                    }
                }
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, headers: responseHeaders, text: async () => text });
            });
        });
        req.on('error', reject);
        req.end(body);
    });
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
