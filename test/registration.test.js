import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, startTestApp } from './helpers/harness.js';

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
