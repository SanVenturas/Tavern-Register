import { Console } from 'node:console';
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

// node --test 通过测试子进程的 stdout 传递序列化的测试结果。应用日志混进 stdout 时，运行器的解析器
// 会把紧跟在一条结果消息后面的日志文本当成下一条消息的 4 字节长度头；中文开头的日志（如 "[注册审计]"）
// 第 3 个字节 ≥ 0x80，长度被算成负数，文本被当成序列化数据解析，偶发 "Unable to deserialize cloned data"，
// 整个测试文件失败。
// 只改 console.log 不够：console.info / debug / dir / dirxml 各自直接写 stdout，不经过 console.log。
// 所以整体换成一个两路都写 stderr 的 Console：日志仍然可见，但不进结果通道。只影响测试进程。
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

export const ADMIN_PASSWORD = 'test-admin-password';

/**
 * 启动一个使用临时数据目录和假依赖的应用实例，监听随机端口。
 * 返回 close()，测试结束时调用以关闭服务并删除临时目录。
 * legacyUsers：启动前就写进数据文件的旧版本用户记录（格式同 seedLegacyUsers），用于测试启动时的数据迁移。
 */
export async function startTestApp({ env = {}, legacyUsers } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-test-'));
    if (legacyUsers) {
        writeLegacyUsers(dataDir, legacyUsers);
    }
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

    let app;
    try {
        app = createApp({
            config,
            createSillyTavernClient: sillyTavern.factory,
            oauthService: oauth,
            emailService: email,
            clock,
        });
    } catch (error) {
        fs.rmSync(dataDir, { recursive: true, force: true });
        throw error;
    }

    const server = await listenOnFetchablePort(app);
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    return {
        baseUrl,
        dataDir,
        config,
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
 * 默认用 fetch 发请求；指定 clientAddress 时改用 node:http，以便绑定出口地址。
 */
function createSession(baseUrl, { clientAddress } = {}) {
    const cookies = new Map();

    async function request(method, pathname, { json, form, headers = {} } = {}) {
        const finalHeaders = { ...headers };
        if (cookies.size) {
            finalHeaders.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        }
        let body;
        if (form !== undefined) {
            // FormData：由 fetch 自动设置 multipart 边界
            body = form;
        } else if (json !== undefined) {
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
        /** 以 multipart/form-data 提交（FormData） */
        postForm: (pathname, form, options) => request('POST', pathname, { ...options, form }),
        put: (pathname, json, options) => request('PUT', pathname, { ...options, json }),
        patch: (pathname, json, options) => request('PATCH', pathname, { ...options, json }),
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
    writeLegacyUsers(testApp.dataDir, users);
}

/** 把旧版本格式的用户记录直接写进某个数据目录（模块测试用，不需要启动应用） */
export function writeLegacyUsers(dataDir, users) {
    const records = users.map((user, index) => ({
        id: index + 1,
        name: user.handle,
        registeredAt: '2025-01-01T00:00:00.000Z',
        registrationStatus: 'active',
        serverId: null,
        ...user,
    }));
    fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify(records, null, 2));
}
