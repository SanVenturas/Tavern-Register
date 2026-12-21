import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, loginAsAdmin, startTestApp } from './helpers/harness.js';

let app;

beforeEach(async () => {
    app = await startTestApp();
});

afterEach(async () => {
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

test('绑定服务器后，账号建到 SillyTavern 上并返回登录地址', async () => {
    const server = await addServer(app, { url: 'http://st-one.test:8000' });
    const user = app.newSession();
    await user.post('/register', { handle: 'Alice', name: 'Alice', password: 'alice-password' });

    const bind = await user.post('/api/users/bind-server', { serverId: server.id });

    assert.equal(bind.status, 200);
    assert.equal(bind.data.success, true);
    assert.equal(bind.data.loginUrl, 'http://st-one.test:8000/login');
    const registerCalls = app.sillyTavern.callsTo('registerUser');
    assert.equal(registerCalls.length, 1);
    assert.equal(registerCalls[0].serverUrl, 'http://st-one.test:8000');
    assert.equal(registerCalls[0].handle, 'alice');
    assert.equal(registerCalls[0].name, 'Alice');
    assert.equal(registerCalls[0].password, 'alice-password');

    const status = await user.get('/api/user/status');
    assert.equal(status.data.registrationStatus, 'active');
    assert.equal(status.data.serverId, server.id);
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
