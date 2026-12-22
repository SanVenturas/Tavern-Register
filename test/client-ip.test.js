import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { ADMIN_PASSWORD, addServer, loginAsAdmin, oauthLogin, startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

test('默认配置下，换着 X-Forwarded-For 连续登录失败，管理员登录照样被锁定', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: '3' } });
    const attacker = app.newSession();

    for (let i = 1; i <= 3; i++) {
        const res = await attacker.post('/api/admin/login', { password: 'wrong' }, {
            headers: { 'x-forwarded-for': `198.51.100.${i}` },
        });
        assert.equal(res.status, 401);
    }

    const locked = await attacker.post('/api/admin/login', { password: ADMIN_PASSWORD }, {
        headers: { 'x-forwarded-for': '198.51.100.99' },
    });
    assert.equal(locked.status, 429);
});

// 127.0.0.1 不受"每个 IP 只能注册一次"限制（本机调试豁免），所以这里用 127.0.0.2 作为访客的出口地址。
const VISITOR_ADDRESS = '127.0.0.2';

test('开启 IP 限制、默认配置下，伪造 X-Forwarded-For 不能注册第二个账号', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true' } });
    const server = await addServer(app);

    const alice = app.newSession({ clientAddress: VISITOR_ADDRESS });
    const first = await alice.post(
        '/register',
        { handle: 'alice', name: 'Alice', password: 'alice-password' },
        { headers: { 'x-forwarded-for': '198.51.100.1' } },
    );
    assert.equal(first.status, 201);
    const bind = await alice.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });
    assert.equal(bind.status, 200);

    const second = await app.newSession({ clientAddress: VISITOR_ADDRESS }).post(
        '/register',
        { handle: 'bob', name: 'Bob', password: 'bob-password' },
        { headers: { 'x-forwarded-for': '198.51.100.2' } },
    );
    assert.equal(second.status, 403);
    assert.equal(second.data.success, false);
});

test('配置了可信代理时，按转发头里的真实客户端 IP 执行"每个 IP 只能注册一次"', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true', TRUSTED_PROXY: 'loopback' } });
    const server = await addServer(app);

    const alice = app.newSession();
    const first = await alice.post(
        '/register',
        { handle: 'alice', name: 'Alice', password: 'alice-password' },
        { headers: { 'x-forwarded-for': '203.0.113.7' } },
    );
    assert.equal(first.status, 201);
    await alice.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });

    const sameClient = await app.newSession().post(
        '/register',
        { handle: 'bob', name: 'Bob', password: 'bob-password' },
        { headers: { 'x-forwarded-for': '203.0.113.7' } },
    );
    assert.equal(sameClient.status, 403);

    const otherClient = await app.newSession().post(
        '/register',
        { handle: 'carol', name: 'Carol', password: 'carol-password' },
        { headers: { 'x-forwarded-for': '203.0.113.8' } },
    );
    assert.equal(otherClient.status, 201);

    const admin = await loginAsAdmin(app);
    const list = await admin.get('/api/admin/users');
    const alicesIp = list.data.users.find(u => u.handle === 'alice').ip;
    assert.equal(alicesIp, '203.0.113.7');
});

test('转发头里是一段 HTML 时，保存下来的 IP 是 unknown', async () => {
    app = await startTestApp({ env: { TRUSTED_PROXY: 'loopback' } });
    await addServer(app);

    const res = await app.newSession().post(
        '/register',
        { handle: 'mallory', name: 'Mallory', password: 'mallory-password' },
        { headers: { 'x-forwarded-for': '<img src=x onerror=alert(1)>' } },
    );
    assert.equal(res.status, 201);

    const admin = await loginAsAdmin(app);
    const list = await admin.get('/api/admin/users');
    assert.equal(list.data.users.find(u => u.handle === 'mallory').ip, 'unknown');
});

test('开启 IP 限制时，转发头不是合法 IP 也不能绕过"每个 IP 只能注册一次"', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true', TRUSTED_PROXY: 'loopback' } });
    const server = await addServer(app);

    const mallory = app.newSession();
    const first = await mallory.post(
        '/register',
        { handle: 'mallory', name: 'Mallory', password: 'mallory-password' },
        { headers: { 'x-forwarded-for': '<img src=x>' } },
    );
    assert.equal(first.status, 201);
    assert.equal((await mallory.post('/api/users/bind-server', { handle: 'mallory', serverId: server.id })).status, 200);

    const second = await app.newSession().post(
        '/register',
        { handle: 'mallory2', name: 'Mallory', password: 'mallory-password' },
        { headers: { 'x-forwarded-for': 'not-an-ip' } },
    );
    assert.equal(second.status, 403);
});

test('开启 IP 限制时，同一 IP 注册了还没选服的账号，也不能再注册第二个', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true' } });
    const server = await addServer(app);

    const alice = app.newSession({ clientAddress: VISITOR_ADDRESS });
    const bob = app.newSession({ clientAddress: VISITOR_ADDRESS });
    const first = await alice.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    const second = await bob.post('/register', { handle: 'bob', name: 'Bob', password: 'bob-password' });

    assert.equal(first.status, 201);
    assert.equal(second.status, 403);
    assert.equal((await bob.post('/api/users/bind-server', { handle: 'bob', serverId: server.id })).status, 401);
    assert.equal((await alice.post('/api/users/bind-server', { handle: 'alice', serverId: server.id })).status, 200);
    assert.deepEqual(app.sillyTavern.callsTo('registerUser').map(c => c.handle), ['alice']);
});

test('开启 IP 限制时，同一 IP 的两个第三方账号同时停在验证页，只有先提交的能建档', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true', REQUIRE_EMAIL_VERIFICATION: 'true' } });
    await addServer(app);

    const first = await oauthLogin(app, 'github', { id: '1', username: 'one', displayName: 'One' },
        app.newSession({ clientAddress: VISITOR_ADDRESS }));
    const second = await oauthLogin(app, 'github', { id: '2', username: 'two', displayName: 'Two' },
        app.newSession({ clientAddress: VISITOR_ADDRESS }));
    assert.equal(first.callback.headers.get('location'), '/oauth/invite');
    assert.equal(second.callback.headers.get('location'), '/oauth/invite');

    const submit = async (session, email) => {
        await app.email.sendVerificationCode(email);
        return session.post('/oauth/invite', { email, emailCode: app.email.lastCodeFor(email) });
    };
    const created = await submit(first.session, 'one@example.test');
    const blocked = await submit(second.session, 'two@example.test');

    assert.equal(created.status, 200);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.success, false);
});

/** 在 fn 执行期间收集 console.warn 的输出 */
async function captureWarnings(fn) {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
        await fn();
    } finally {
        console.warn = original;
    }
    return warnings;
}

test('没配置可信代理却收到 X-Forwarded-For 时，提醒一次要配置 TRUSTED_PROXY', async () => {
    app = await startTestApp();
    const visitor = app.newSession();

    const warnings = await captureWarnings(async () => {
        await visitor.get('/api/config');
        await visitor.get('/api/config', { headers: { 'x-forwarded-for': '203.0.113.7' } });
        await visitor.get('/api/config', { headers: { 'x-forwarded-for': '203.0.113.8' } });
    });

    const proxyWarnings = warnings.filter(w => w.includes('TRUSTED_PROXY'));
    assert.equal(proxyWarnings.length, 1);
});

test('配置了可信代理时，收到 X-Forwarded-For 不提醒', async () => {
    app = await startTestApp({ env: { TRUSTED_PROXY: 'loopback' } });

    const warnings = await captureWarnings(async () => {
        await app.newSession().get('/api/config', { headers: { 'x-forwarded-for': '203.0.113.7' } });
    });

    assert.deepEqual(warnings.filter(w => w.includes('TRUSTED_PROXY')), []);
});
