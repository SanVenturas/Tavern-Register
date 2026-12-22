import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, ADMIN_PASSWORD, currentHandle, loginAsAdmin, oauthLogin, startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

/** 新开一个浏览器会话，注册一个手动账号，返回它的会话 */
async function register(handle) {
    const session = app.newSession();
    const res = await session.post('/register', { handle, name: handle, password: `${handle}-password` });
    assert.equal(res.status, 201, res.text);
    return session;
}

test('退出登录后没有当前账号，停在登录页，可以登录另一个账号', async () => {
    app = await startTestApp();
    await addServer(app);
    await register('bob');
    const browser = await register('alice');

    const res = await browser.post('/api/logout');

    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { success: true, redirectUrl: '/login' });
    assert.equal(await currentHandle(browser), null);
    assert.equal((await browser.get('/login')).status, 200);
    assert.equal((await browser.get('/select-server')).headers.get('location'), '/login');
    assert.equal((await browser.post('/api/login', { handle: 'bob', password: 'bob-password' })).status, 200);
    assert.equal(await currentHandle(browser), 'bob');
});

test('没有当前账号时退出登录也算成功；退出接口不接受 GET', async () => {
    app = await startTestApp();
    await addServer(app);

    assert.equal((await app.newSession().post('/api/logout')).status, 200);
    const browser = await register('alice');
    await browser.get('/api/logout');
    assert.equal(await currentHandle(browser), 'alice');
});

test('账号已被管理员删除时也能退出登录，停在登录页', async () => {
    app = await startTestApp();
    const server = await addServer(app);
    const browser = await register('alice');
    const admin = await loginAsAdmin(app);
    const deleted = await admin.post('/api/admin/users/delete-remote', { handle: 'alice', serverId: server.id });
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal((await browser.get('/api/user/status')).status, 404);

    assert.equal((await browser.post('/api/logout')).status, 200);

    assert.equal((await browser.get('/login')).status, 200);
});

test('用户退出登录不影响同一浏览器的后台登录；后台退出后用户也退出', async () => {
    app = await startTestApp();
    await addServer(app);
    const browser = await register('alice');
    await browser.post('/api/admin/login', { password: ADMIN_PASSWORD });

    await browser.post('/api/logout');
    assert.equal(await currentHandle(browser), null);
    assert.equal((await browser.get('/api/admin/stats')).status, 200);

    await browser.post('/api/login', { handle: 'alice', password: 'alice-password' });
    await browser.post('/api/admin/logout');
    assert.equal(await currentHandle(browser), null);
    assert.equal((await browser.get('/api/admin/stats')).status, 401);
});

test('退出登录会丢掉进行中的第三方登录和补交凭证', async () => {
    app = await startTestApp({ env: { REQUIRE_INVITE_CODE: 'true', ENABLE_GITHUB_OAUTH: 'true', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' } });
    await addServer(app);
    const { session, callback } = await oauthLogin(app, 'github', { id: '7', username: 'alice', displayName: 'Alice' });
    assert.equal(callback.headers.get('location'), '/oauth/invite');
    const auth = await session.get('/oauth/auth/github');
    const state = new URL(auth.headers.get('location')).searchParams.get('state');

    await session.post('/api/logout');

    assert.equal((await session.get('/oauth/invite')).headers.get('location'), '/');
    assert.equal((await session.get(`/oauth/callback/github?code=c&state=${state}`)).status, 400);
});

test('第三方登录的用户退出后，响应里带有提供商名称；用密码登录的用户没有', async () => {
    app = await startTestApp();
    await addServer(app);
    for (const [provider, name] of [['github', 'GitHub'], ['discord', 'Discord'], ['linuxdo', 'Linux.do']]) {
        const { session } = await oauthLogin(app, provider, { id: '7', username: `${provider}-user`, displayName: 'X' });
        assert.equal((await session.post('/api/logout')).data.oauthProviderName, name);
    }
    assert.equal('oauthProviderName' in (await (await register('alice')).post('/api/logout')).data, false);
});

/** 让 alice 的选服停在 SillyTavern 开号这一步，期间执行 during，再让开号完成，返回选服的响应 */
async function selectServerWhile(browser, server, during) {
    const hold = app.sillyTavern.holdRegistration();
    const selecting = browser.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });
    await hold.started;
    await during();
    hold.release();
    return selecting;
}

test('开号进行中退出登录，开号照常完成，但浏览器保持退出状态', async () => {
    app = await startTestApp();
    const server = await addServer(app);
    const browser = await register('alice');

    const selected = await selectServerWhile(browser, server, () => browser.post('/api/logout'));

    assert.equal(selected.status, 200, selected.text);
    assert.equal(await currentHandle(browser), null);
    await browser.post('/api/login', { handle: 'alice', password: 'alice-password' });
    assert.equal((await browser.get('/api/user/status')).data.registrationStatus, 'active');
});

test('开号进行中从后台退出，开号完成后用户和后台都保持退出状态', async () => {
    app = await startTestApp();
    const server = await addServer(app);
    const browser = await register('alice');
    await browser.post('/api/admin/login', { password: ADMIN_PASSWORD });

    const selected = await selectServerWhile(browser, server, () => browser.post('/api/admin/logout'));

    assert.equal(selected.status, 200, selected.text);
    assert.equal(await currentHandle(browser), null);
    assert.equal((await browser.get('/api/admin/stats')).status, 401);
});

test('开号进行中换了账号，开号完成后当前账号仍是新账号，它暂存的密码还能用来选服', async () => {
    app = await startTestApp();
    const server = await addServer(app);
    await register('bob');
    const browser = await register('alice');

    await selectServerWhile(browser, server, async () => {
        await browser.post('/api/logout');
        await browser.post('/api/login', { handle: 'bob', password: 'bob-password' });
    });

    assert.equal(await currentHandle(browser), 'bob');
    assert.equal((await browser.post('/api/users/bind-server', { handle: 'bob', serverId: server.id })).status, 200);
    assert.equal(app.sillyTavern.callsTo('registerUser').at(-1).password, 'bob-password');
});

test('第三方登录回调处理到一半时从后台退出，回调完成后用户和后台都保持退出状态', async () => {
    app = await startTestApp();
    await addServer(app);
    const browser = app.newSession();
    await browser.post('/api/admin/login', { password: ADMIN_PASSWORD });
    const hold = app.oauth.holdExchange();
    const entering = oauthLogin(app, 'github', { id: '7', username: 'alice', displayName: 'Alice' }, browser);
    await hold.started;

    await browser.post('/api/admin/logout');
    hold.release();

    assert.equal((await entering).callback.status, 400);
    assert.equal(await currentHandle(browser), null);
    assert.equal((await browser.get('/api/admin/stats')).status, 401);
});

/** 点第三方登录后，跳转地址里要求提供商做什么（prompt 参数），没有时为 null */
async function promptOf(session, provider) {
    const res = await session.get(`/oauth/auth/${provider}`);
    return new URL(res.headers.get('location')).searchParams.get('prompt');
}

test('退出登录后，GitHub 和 Discord 要求重新确认身份，取消后再点仍然要求；登录成功后不再要求', async () => {
    app = await startTestApp();
    await addServer(app);
    const octo = { id: '7', username: 'octo', displayName: 'Octo' };
    const { session } = await oauthLogin(app, 'github', octo);
    assert.equal(await promptOf(session, 'github'), null);
    assert.equal(await promptOf(session, 'discord'), null);

    await session.post('/api/logout');

    assert.equal(await promptOf(session, 'github'), 'select_account');
    assert.equal(await promptOf(session, 'github'), 'select_account');
    assert.equal(await promptOf(session, 'discord'), 'consent');
    assert.equal(await promptOf(session, 'linuxdo'), null);
    await oauthLogin(app, 'github', octo, session);
    assert.equal(await promptOf(session, 'github'), null);
});

test('选服时带的用户名不是当前账号，或者没有带，都会被拒绝，不开号', async () => {
    app = await startTestApp();
    const server = await addServer(app);
    await register('bob');
    const browser = await register('alice');
    await browser.post('/api/logout');
    await browser.post('/api/login', { handle: 'bob', password: 'bob-password' });

    for (const handle of ['alice', undefined]) {
        const res = await browser.post('/api/users/bind-server', { handle, serverId: server.id });
        assert.equal(res.status, 409, res.text);
        assert.equal(res.data.message, '登录的账号已经变了，请刷新页面');
    }

    assert.equal(app.sillyTavern.callsTo('registerUser').length, 0);
    assert.equal((await browser.get('/api/user/status')).data.registrationStatus, 'pending_selection');
});

test('下载备份时带的用户名不是当前账号，或者没有带，都会被拒绝', async () => {
    app = await startTestApp();
    const server = await addServer(app);
    const browser = await register('alice');
    await browser.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });

    for (const handle of ['bob', undefined]) {
        const res = await browser.post('/api/users/backup-download', { handle, serverId: server.id });
        assert.equal(res.status, 409, res.text);
    }

    assert.equal(app.sillyTavern.callsTo('downloadBackup').length, 0);
});

test('第三方登录回调处理到一半时用户退出，回调完成后仍是退出状态', async () => {
    app = await startTestApp();
    await addServer(app);
    const browser = await register('bob');
    const hold = app.oauth.holdExchange();
    const entering = oauthLogin(app, 'github', { id: '7', username: 'alice', displayName: 'Alice' }, browser);
    await hold.started;

    await browser.post('/api/logout');
    hold.release();

    assert.equal((await entering).callback.status, 400);
    assert.equal(await currentHandle(browser), null);
});

test('第三方登录回调处理到一半时又点了一次第三方登录，两次都能完成', async () => {
    app = await startTestApp();
    await addServer(app);
    const browser = app.newSession();
    const hold = app.oauth.holdExchange();
    const first = oauthLogin(app, 'github', { id: '7', username: 'alice', displayName: 'Alice' }, browser);
    await hold.started;
    const auth = await browser.get('/oauth/auth/github');
    const state = new URL(auth.headers.get('location')).searchParams.get('state');
    hold.release();

    assert.equal((await first).callback.headers.get('location'), '/select-server');
    const second = await browser.get(`/oauth/callback/github?code=c&state=${state}`);
    assert.equal(second.headers.get('location'), '/select-server');
});

test('用户状态不让浏览器缓存：退出后按“返回”，不会从缓存里读到上一个账号', async () => {
    app = await startTestApp();
    await addServer(app);
    const browser = await register('alice');

    assert.equal((await browser.get('/api/user/status')).headers.get('cache-control'), 'no-store');
});
