// 第三方登录的 HTTP 层：只测注册 module 的结果到重定向、HTML 页面和响应字段的映射，以及会话读写。
// 第三方身份进入、补交凭证建档的规则在 registration-oauth.test.js 里直接测注册 module。
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, currentHandle, oauthLogin, startTestApp } from './helpers/harness.js';

const OCTO = { id: '42', username: 'octo', displayName: 'Octo' };

let app;

afterEach(async () => {
    await app?.close();
    app = null;
});

test('OAuth 回调建档后重定向到选服页，会话进入新账号，选服页只有第一次查询用户状态时拿到生成的密码', async () => {
    app = await startTestApp();
    await addServer(app);

    const { session, callback } = await oauthLogin(app, 'github', OCTO);

    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/select-server');
    const first = await session.get('/api/user/status');
    const second = await session.get('/api/user/status');
    assert.equal(first.data.handle, 'octo');
    assert.equal(typeof first.data.generatedPassword, 'string');
    assert.equal(second.status, 200);
    assert.equal(second.data.generatedPassword, undefined);
});

test('待选服的 OAuth 用户在新会话里再次登录，进入原账号，选服页展示一次新生成的密码', async () => {
    app = await startTestApp();
    await addServer(app);
    const first = await oauthLogin(app, 'github', OCTO);
    const firstPassword = (await first.session.get('/api/user/status')).data.generatedPassword;

    const { session, callback } = await oauthLogin(app, 'github', OCTO);

    assert.equal(callback.headers.get('location'), '/select-server');
    const status = await session.get('/api/user/status');
    assert.equal(status.data.handle, 'octo');
    assert.equal(typeof status.data.generatedPassword, 'string');
    assert.notEqual(status.data.generatedPassword, firstPassword);
});

test('OAuth 回调遇到没有开放的服务器时返回 503 错误页，IP 名额已用完时返回 403 错误页，都不进入任何账号', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true' } });

    const noServer = await oauthLogin(app, 'github', OCTO);
    assert.equal(noServer.callback.status, 503);
    assert.match(noServer.callback.text, /暂无可用服务器，请稍后再试。/);
    assert.equal(await currentHandle(noServer.session), null);

    await addServer(app);
    // 本机回环地址不受 IP 限制，换一个访客地址
    const visitor = { clientAddress: '127.0.0.2' };
    await app.newSession(visitor).post('/register', { handle: 'alice', name: 'Alice' });
    const ipUsed = await oauthLogin(app, 'github', OCTO, app.newSession(visitor));
    assert.equal(ipUsed.callback.status, 403);
    assert.match(ipUsed.callback.text, /注册受限/);
    assert.match(ipUsed.callback.text, /每个 IP 只能注册一次。/);
    assert.match(ipUsed.callback.text, /href="\/login"/);
    assert.equal(await currentHandle(ipUsed.session), null);
});

test('OAuth 回调的 state 对不上或没有授权码时返回 400 错误页', async () => {
    app = await startTestApp();
    await addServer(app);
    const session = app.newSession();
    app.oauth.setNextUser(OCTO);
    await session.get('/oauth/auth/github');

    const badState = await session.get('/oauth/callback/github?code=fake-code&state=wrong');
    assert.equal(badState.status, 400);
    assert.match(badState.text, /State 验证失败/);

    const auth = await session.get('/oauth/auth/github');
    const state = new URL(auth.headers.get('location')).searchParams.get('state');
    const noCode = await session.get(`/oauth/callback/github?state=${state}`);
    assert.equal(noCode.status, 400);
    assert.match(noCode.text, /未收到授权码/);
    assert.equal(await currentHandle(session), null);
});
