// 第三方登录的 HTTP 层：只测注册 module 的结果到重定向、HTML 页面和响应字段的映射，以及会话读写。
// 第三方身份进入、补交凭证建档的规则在 registration-oauth.test.js 里直接测注册 module。
import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import { DataStore } from '../src/dataStore.js';
import { addServer, currentHandle, loginAsAdmin, oauthLogin, startTestApp } from './helpers/harness.js';

const OCTO = { id: '42', username: 'octo', displayName: 'Octo' };

let app;

afterEach(async () => {
    mock.restoreAll();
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

/** 开启邮箱验证，走完 OAuth 回调停在补交凭证页，返回该会话 */
async function untilCredentialsPage(env = {}) {
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true', ...env } });
    await addServer(app);
    const { session, callback } = await oauthLogin(app, 'github', OCTO);
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/oauth/invite');
    return session;
}

async function submitEmail(session, email = 'octo@example.test') {
    await app.email.sendVerificationCode(email);
    return session.post('/oauth/invite', { email, emailCode: app.email.lastCodeFor(email) });
}

test('要求注册凭证时 OAuth 回调重定向到补交凭证页；提交后建档，生成的密码只在这次响应里返回，会话进入新账号', async () => {
    const session = await untilCredentialsPage();
    const page = await session.get('/oauth/invite');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);

    const submit = await submitEmail(session);

    assert.equal(submit.status, 200);
    assert.equal(submit.data.success, true);
    assert.equal(submit.data.handle, 'octo');
    assert.equal(typeof submit.data.generatedPassword, 'string');
    assert.equal(submit.data.loginUrl, '/select-server');
    assert.equal(submit.data.redirectUrl, '/select-server');
    const status = await session.get('/api/user/status');
    assert.equal(status.data.handle, 'octo');
    assert.equal(status.data.generatedPassword, undefined);
    // 补交凭证完成后暂存数据被清掉，补交凭证页不再打开
    assert.equal((await session.get('/oauth/invite')).headers.get('location'), '/');
});

test('补交凭证时第三方身份已在别处建档，返回 isAlreadyRegistered 并直接登录，选服页展示一次新密码', async () => {
    const earlier = await untilCredentialsPage();
    const later = (await oauthLogin(app, 'github', OCTO)).session;
    const created = await submitEmail(later);

    const again = await earlier.post('/oauth/invite', { email: 'other@example.test', emailCode: 'whatever' });

    assert.equal(again.status, 200);
    assert.equal(again.data.success, false);
    assert.equal(again.data.isAlreadyRegistered, true);
    assert.equal(again.data.handle, 'octo');
    assert.equal(again.data.loginUrl, '/select-server');
    const status = await earlier.get('/api/user/status');
    assert.equal(status.data.handle, 'octo');
    assert.equal(typeof status.data.generatedPassword, 'string');
    assert.notEqual(status.data.generatedPassword, created.data.generatedPassword);
});

test('补交凭证的失败按 reason 映射状态码：暂存数据已失效 400、邀请码无效 400、没有开放的服务器 503', async () => {
    const session = await untilCredentialsPage({ REQUIRE_INVITE_CODE: 'true' });

    const expired = await app.newSession().post('/oauth/invite', { inviteCode: 'ANYTHING' });
    assert.equal(expired.status, 400);
    assert.equal(expired.data.message, '会话已过期，请重新登录');

    const badInvite = await session.post('/oauth/invite', { inviteCode: 'NOSUCHCODE' });
    assert.equal(badInvite.status, 400);
    assert.equal(badInvite.data.message, '邀请码不存在');

    const admin = await loginAsAdmin(app);
    const [server] = (await admin.get('/api/admin/servers')).data.servers;
    assert.equal((await admin.put(`/api/admin/servers/${server.id}`, { registrationPaused: true })).status, 200);
    const noServer = await session.post('/oauth/invite', { inviteCode: 'NOSUCHCODE' });
    assert.equal(noServer.status, 503);
    for (const res of [expired, badInvite, noServer]) {
        assert.equal(res.data.success, false);
    }
});

test('OAuth 回调的 state 对不上或没有授权码时，会话里第三方登录的临时状态全部清掉，包括暂存的补交凭证数据', async () => {
    const badStateSession = await untilCredentialsPage();
    await badStateSession.get('/oauth/auth/github');
    const badState = await badStateSession.get('/oauth/callback/github?code=fake-code&state=wrong');
    assert.equal(badState.status, 400);
    assert.equal((await badStateSession.get('/oauth/invite')).headers.get('location'), '/');

    const noCodeSession = (await oauthLogin(app, 'github', OCTO)).session;
    assert.equal((await noCodeSession.get('/oauth/invite')).status, 200);
    const auth = await noCodeSession.get('/oauth/auth/github');
    const state = new URL(auth.headers.get('location')).searchParams.get('state');
    const noCode = await noCodeSession.get(`/oauth/callback/github?state=${state}`);
    assert.equal(noCode.status, 400);
    assert.equal((await noCodeSession.get('/oauth/invite')).headers.get('location'), '/');
});

test('停在补交凭证页后重走第三方登录，回调直接登录或返回错误页时，丢掉之前暂存的补交凭证数据', async () => {
    const signedIn = await untilCredentialsPage();
    await submitEmail((await oauthLogin(app, 'github', OCTO)).session);
    const again = await oauthLogin(app, 'github', OCTO, signedIn);
    assert.equal(again.callback.headers.get('location'), '/select-server');
    assert.equal((await signedIn.get('/oauth/invite')).headers.get('location'), '/');

    const failed = (await oauthLogin(app, 'github', { id: '7', username: 'mona', displayName: 'Mona' })).session;
    const admin = await loginAsAdmin(app);
    const [server] = (await admin.get('/api/admin/servers')).data.servers;
    assert.equal((await admin.put(`/api/admin/servers/${server.id}`, { registrationPaused: true })).status, 200);
    const failedAgain = await oauthLogin(app, 'github', { id: '7', username: 'mona', displayName: 'Mona' }, failed);
    assert.equal(failedAgain.callback.status, 503);
    assert.equal((await failed.get('/oauth/invite')).headers.get('location'), '/');
});

test('补交凭证时出现意外错误（例如数据文件写不进去）返回 JSON 500 和错误原文', async () => {
    const session = await untilCredentialsPage();
    mock.method(console, 'error', () => {});
    mock.method(DataStore.prototype, 'recordUser', () => {
        throw new Error('磁盘已满');
    });

    const res = await submitEmail(session);

    assert.equal(res.status, 500);
    assert.deepEqual(res.data, { success: false, message: '磁盘已满' });
});

test('补交凭证时同时没有开放的服务器、IP 名额也已用完，先报没有开放的服务器（503）', async () => {
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true', ENABLE_IP_LIMIT: 'true' } });
    const server = await addServer(app);
    // 本机回环地址不受 IP 限制，换一个访客地址
    const visitor = { clientAddress: '127.0.0.2' };
    const { session, callback } = await oauthLogin(app, 'github', OCTO, app.newSession(visitor));
    assert.equal(callback.headers.get('location'), '/oauth/invite');
    await app.email.sendVerificationCode('alice@example.test');
    const alice = await app.newSession(visitor).post('/register', {
        handle: 'alice',
        name: 'Alice',
        email: 'alice@example.test',
        emailCode: app.email.lastCodeFor('alice@example.test'),
    });
    assert.equal(alice.status, 201);
    const admin = await loginAsAdmin(app);
    assert.equal((await admin.put(`/api/admin/servers/${server.id}`, { registrationPaused: true })).status, 200);

    const res = await submitEmail(session);

    assert.equal(res.status, 503);
    assert.deepEqual(res.data, { success: false, message: '暂无可用服务器，请稍后再试' });
});

test('OAuth 建档的审计日志时间戳取自应用注入的时钟', async () => {
    app = await startTestApp();
    await addServer(app);
    app.clock.advance(3 * 24 * 60 * 60 * 1000);
    const auditLines = [];
    mock.method(console, 'info', (line) => auditLines.push(line));

    await oauthLogin(app, 'github', OCTO);

    const audit = auditLines.filter(line => line.startsWith('[OAuth注册审计]'));
    assert.equal(audit.length, 1);
    assert.match(audit[0], /时间 2026-01-04T00:00:00\.000Z，/);
    assert.match(audit[0], /提供商 github，用户名 octo/);
});
