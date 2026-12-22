import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import path from 'node:path';

import { DataStore } from '../src/dataStore.js';
import { addServer, loginAsAdmin, seedLegacyUsers, startTestApp } from './helpers/harness.js';

let app;

beforeEach(async () => {
    app = await startTestApp();
});

afterEach(async () => {
    mock.restoreAll();
    await app.close();
});

test('没有可用服务器时，注册返回 503', async () => {
    const user = app.newSession();

    const res = await user.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });

    assert.equal(res.status, 503);
    assert.equal(res.data.success, false);
});

test('手动注册后，同一会话能打开选服页', async () => {
    await addServer(app);
    const user = app.newSession();

    const register = await user.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    assert.equal(register.status, 201);
    assert.equal(register.data.handle, 'alice');

    const page = await user.get('/select-server');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
});

test('刚建档的账号访问首页或登录页时，直接进入选服页', async () => {
    await addServer(app);
    const user = app.newSession();
    const register = await user.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    assert.equal(register.status, 201);

    const home = await user.get('/');
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/select-server');

    const login = await user.get('/login');
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/select-server');
});

test('没有当前账号时，首页送回登录页，登录页正常显示', async () => {
    const visitor = app.newSession();

    const home = await visitor.get('/');
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/login');

    const login = await visitor.get('/login');
    assert.equal(login.status, 200);
});

test('选服成功：用会话里暂存的密码开号，返回登录地址；之后用户状态里是已开通和所选服务器', async () => {
    const server = await addServer(app, { url: 'http://st-one.test:8000' });
    const user = app.newSession();
    await user.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });

    const bind = await user.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });

    assert.equal(bind.status, 200);
    assert.equal(bind.data.success, true);
    assert.equal(bind.data.loginUrl, 'http://st-one.test:8000/login');
    assert.deepEqual(app.sillyTavern.callsTo('registerUser').map(c => [c.handle, c.password]), [['alice', 'alice-password']]);
    const status = await user.get('/api/user/status');
    assert.equal(status.data.registrationStatus, 'active');
    assert.equal(status.data.serverId, server.id);
});

test('选服时 SillyTavern 开号失败返回 502 和原因；会话里的暂存密码还在，换一台服务器重试能成功', async () => {
    const broken = await addServer(app, { url: 'http://st-one.test:8000' });
    const other = await addServer(app, { url: 'http://st-two.test:8000' });
    app.sillyTavern.addExistingUser('http://st-one.test:8000', 'alice');
    const user = app.newSession();
    await user.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });

    const failed = await user.post('/api/users/bind-server', { handle: 'alice', serverId: broken.id });

    assert.equal(failed.status, 502);
    assert.equal(failed.data.success, false);
    assert.equal(failed.data.message, '注册失败: 该用户已存在');
    assert.equal((await user.get('/api/user/status')).data.registrationStatus, 'pending_selection');

    const retried = await user.post('/api/users/bind-server', { handle: 'alice', serverId: other.id });

    assert.equal(retried.status, 200);
    assert.equal(retried.data.loginUrl, 'http://st-two.test:8000/login');
    assert.deepEqual(app.sillyTavern.callsTo('registerUser').map(c => [c.serverUrl, c.password]), [
        ['http://st-one.test:8000', 'alice-password'],
        ['http://st-two.test:8000', 'alice-password'],
    ]);
});

test('选服失败的原因映射成对应的状态码：没选服务器 400、已开通 400、服务器不存在 404、暂停注册 403', async () => {
    const server = await addServer(app);
    const paused = await addServer(app);
    const admin = await loginAsAdmin(app);
    await admin.put(`/api/admin/servers/${paused.id}`, { registrationPaused: true });
    const awaitingSelection = app.newSession();
    await awaitingSelection.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    const provisioned = app.newSession();
    await provisioned.post('/register', { handle: 'bob', name: 'Bob', password: 'bob-password' });
    assert.equal((await provisioned.post('/api/users/bind-server', { handle: 'bob', serverId: server.id })).status, 200);

    const noServer = await awaitingSelection.post('/api/users/bind-server', { handle: 'alice' });
    const alreadyProvisioned = await provisioned.post('/api/users/bind-server', { handle: 'bob', serverId: server.id });
    const missing = await awaitingSelection.post('/api/users/bind-server', { handle: 'alice', serverId: 999 });
    const pausedResult = await awaitingSelection.post('/api/users/bind-server', { handle: 'alice', serverId: paused.id });

    assert.equal(noServer.status, 400);
    assert.equal(alreadyProvisioned.status, 400);
    assert.equal(missing.status, 404);
    assert.equal(pausedResult.status, 403);
    for (const res of [noServer, alreadyProvisioned, missing, pausedResult]) {
        assert.equal(res.data.success, false);
        assert.equal(typeof res.data.message, 'string');
    }
});

/**
 * 让会话里的当前账号回到待选服、且会话里没有它的暂存密码（相当于暂存密码随旧会话丢了）：
 * 先正常选服（成功后暂存密码被清除），再把数据文件里的账号改回待选服。
 */
async function awaitingSelectionWithoutStash(account) {
    const first = await addServer(app, { url: 'http://st-first.test:8000' });
    const browser = app.newSession();
    await browser.post('/register', { handle: account.handle, name: account.handle, password: 'first-password' });
    assert.equal((await browser.post('/api/users/bind-server', { handle: account.handle, serverId: first.id })).status, 200);
    const { password } = JSON.parse(fs.readFileSync(path.join(app.dataDir, 'users.json'), 'utf8'))[0];
    seedLegacyUsers(app, [{ registrationStatus: 'pending_selection', password, ...account }]);
    const server = await addServer(app, { url: 'http://st-second.test:8000' });
    return { browser, server };
}

test('会话里没有暂存密码时，手动建档的账号返回 409 和 needsPassword；带上新密码重试即可开号，之后用新密码能登录', async () => {
    const { browser, server } = await awaitingSelectionWithoutStash({ handle: 'alice', registrationMethod: 'manual' });

    const needsPassword = await browser.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });

    assert.equal(needsPassword.status, 409);
    assert.equal(needsPassword.data.success, false);
    assert.equal(needsPassword.data.needsPassword, true);
    assert.equal(needsPassword.data.needsOAuth, undefined);

    const retried = await browser.post('/api/users/bind-server', { handle: 'alice', serverId: server.id, password: 'new-password' });

    assert.equal(retried.status, 200);
    assert.equal(app.sillyTavern.callsTo('registerUser').at(-1).password, 'new-password');
    assert.equal((await app.newSession().post('/api/login', { handle: 'alice', password: 'new-password' })).status, 200);
});

test('会话里没有暂存密码时，第三方登录的账号返回 409 和 needsOAuth', async () => {
    const { browser, server } = await awaitingSelectionWithoutStash({
        handle: 'alice', registrationMethod: 'oauth:github', oauthProvider: 'github', oauthId: '101',
    });

    const res = await browser.post('/api/users/bind-server', { handle: 'alice', serverId: server.id, password: 'whatever' });

    assert.equal(res.status, 409);
    assert.equal(res.data.success, false);
    assert.equal(res.data.needsOAuth, true);
    assert.equal(res.data.needsPassword, undefined);
});

test('输入超长时返回 400 和提示，而不是 500', async () => {
    await addServer(app);
    const user = app.newSession();

    const res = await user.post('/register', { handle: 'alice', name: 'Alice', password: 'x'.repeat(129) });

    assert.equal(res.status, 400);
    assert.equal(res.data.success, false);
    assert.equal(res.data.message, '密码过长（最多 128 个字符）');
});

test('建档失败的原因映射成对应的状态码：用户名已占用 409、邀请码无效 400、邮箱已被使用 409、验证码错误 400', async () => {
    await app.close();
    app = await startTestApp({ env: { REQUIRE_INVITE_CODE: 'true', REQUIRE_EMAIL_VERIFICATION: 'true' } });
    await addServer(app);
    const admin = await loginAsAdmin(app);
    const codes = (await admin.post('/api/admin/invite-codes', { count: 1, maxUses: 10 })).data.codes;
    const inviteCode = codes[0].code;
    const alice = app.newSession();
    await alice.post('/api/email/send-code', { email: 'alice@example.test' });
    const created = await alice.post('/register', {
        handle: 'alice', name: 'Alice', password: 'pw', inviteCode,
        email: 'alice@example.test', emailCode: app.email.lastCodeFor('alice@example.test'),
    });
    assert.equal(created.status, 201, created.text);
    const bob = { name: 'Bob', password: 'pw', inviteCode, email: 'bob@example.test', emailCode: '000000' };

    const handleTaken = await app.newSession().post('/register', { ...bob, handle: 'alice' });
    const badInvite = await app.newSession().post('/register', { ...bob, handle: 'bob', inviteCode: 'NOSUCHCODE' });
    const emailTaken = await app.newSession().post('/register', { ...bob, handle: 'bob', email: 'alice@example.test' });
    const wrongCode = await app.newSession().post('/register', { ...bob, handle: 'bob' });

    assert.equal(handleTaken.status, 409);
    assert.match(handleTaken.data.message, /^该用户名已被注册（注册方式：手动注册，注册时间：/);
    assert.equal(badInvite.status, 400);
    assert.equal(badInvite.data.message, '邀请码不存在');
    assert.equal(emailTaken.status, 409);
    assert.equal(wrongCode.status, 400);
    for (const res of [handleTaken, badInvite, emailTaken, wrongCode]) {
        assert.equal(res.data.success, false);
    }
});

test('自己填了密码时，建档响应里不返回 generatedPassword', async () => {
    await addServer(app);

    const res = await app.newSession().post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });

    assert.equal(res.status, 201);
    assert.equal(res.data.generatedPassword, undefined);
});

test('建档时出现意外错误（例如数据文件写不进去）返回 500 和错误原文', async () => {
    await addServer(app);
    mock.method(console, 'error', () => {});
    mock.method(DataStore.prototype, 'recordUser', () => {
        throw new Error('磁盘已满');
    });

    const res = await app.newSession().post('/register', { handle: 'alice', name: 'Alice' });

    assert.equal(res.status, 500);
    assert.deepEqual(res.data, { success: false, message: '磁盘已满' });
});

test('选服时出现意外错误（例如数据文件写不进去）返回 500 和“注册失败: ”加错误原文', async () => {
    const server = await addServer(app);
    const user = app.newSession();
    await user.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    mock.method(console, 'error', () => {});
    mock.method(DataStore.prototype, 'updateUser', () => {
        throw new Error('磁盘已满');
    });

    const res = await user.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });

    assert.equal(res.status, 500);
    assert.deepEqual(res.data, { success: false, message: '注册失败: 磁盘已满' });
});

test('建档的审计日志时间戳取自应用注入的时钟', async () => {
    await addServer(app);
    app.clock.advance(3 * 24 * 60 * 60 * 1000);
    const auditLines = [];
    mock.method(console, 'info', (line) => auditLines.push(line));

    await app.newSession().post('/register', { handle: 'alice', name: 'Alice' });

    const audit = auditLines.filter(line => line.startsWith('[注册审计]'));
    assert.equal(audit.length, 1);
    assert.match(audit[0], /时间 2026-01-04T00:00:00\.000Z，/);
    assert.match(audit[0], /用户名 alice/);
});
