import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { addServer, startTestApp } from './helpers/harness.js';

let app;

/** 数据目录里所有文件的原始内容拼在一起，用来确认明文密码没有落盘 */
function dataDirContents() {
    return fs.readdirSync(app.dataDir, { recursive: true })
        .map(name => path.join(app.dataDir, name))
        .filter(file => fs.statSync(file).isFile())
        .map(file => fs.readFileSync(file, 'utf-8'))
        .join('\n');
}

/** 用假 OAuth 服务走完一次授权回调，返回回调响应 */
async function completeOAuth(session, provider, user) {
    app.oauth.setNextUser(user);
    await session.get(`/oauth/auth/${provider}`);
    return session.get(`/oauth/callback/${provider}?code=fake-code&state=state-${provider}`);
}

beforeEach(async () => {
    app = await startTestApp();
});

afterEach(async () => {
    await app.close();
});

test('不填密码的手动注册，响应里返回随机密码，每次都不同且不是 123456', async () => {
    await addServer(app);

    const first = await app.newSession().post('/register', { handle: 'alice', name: 'Alice' });
    const second = await app.newSession().post('/register', { handle: 'bob', name: 'Bob' });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(typeof first.data.generatedPassword, 'string');
    assert.equal(typeof second.data.generatedPassword, 'string');
    assert.ok(first.data.generatedPassword.length >= 12);
    assert.notEqual(first.data.generatedPassword, second.data.generatedPassword);
    assert.notEqual(first.data.generatedPassword, '123456');
    assert.notEqual(second.data.generatedPassword, '123456');
});

test('OAuth 注册后，选服页能拿到一个随机密码，每次都不同且不是 123456', async () => {
    await addServer(app);
    const first = app.newSession();
    const second = app.newSession();

    const callback = await completeOAuth(first, 'github', { id: '101', username: 'octo', displayName: 'Octo' });
    await completeOAuth(second, 'github', { id: '102', username: 'cat', displayName: 'Cat' });

    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/select-server');
    const firstStatus = await first.get('/api/user/status');
    const secondStatus = await second.get('/api/user/status');
    const firstPassword = firstStatus.data.generatedPassword;
    const secondPassword = secondStatus.data.generatedPassword;
    assert.equal(typeof firstPassword, 'string');
    assert.equal(typeof secondPassword, 'string');
    assert.ok(firstPassword.length >= 12);
    assert.notEqual(firstPassword, secondPassword);
    assert.notEqual(firstPassword, '123456');
    assert.notEqual(secondPassword, '123456');
});

test('OAuth 用户在验证页提交后，响应里返回随机密码', async () => {
    await app.close();
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true' } });
    await addServer(app);
    const user = app.newSession();
    const callback = await completeOAuth(user, 'discord', { id: '201', username: 'dino', displayName: 'Dino' });
    assert.equal(callback.headers.get('location'), '/oauth/invite');
    await app.email.sendVerificationCode('dino@example.test');

    const res = await user.post('/oauth/invite', {
        email: 'dino@example.test',
        emailCode: app.email.lastCodeFor('dino@example.test'),
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(typeof res.data.generatedPassword, 'string');
    assert.ok(res.data.generatedPassword.length >= 12);
    assert.notEqual(res.data.generatedPassword, '123456');
});

test('手动注册的随机密码只在注册响应里返回，选服页查询用户状态时不再返回', async () => {
    await addServer(app);
    const user = app.newSession();

    const register = await user.post('/register', { handle: 'alice', name: 'Alice' });

    assert.equal(typeof register.data.generatedPassword, 'string');
    const status = await user.get('/api/user/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.generatedPassword, undefined);
});

test('OAuth 验证页注册的随机密码只在提交响应里返回，选服页查询用户状态时不再返回', async () => {
    await app.close();
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true' } });
    await addServer(app);
    const user = app.newSession();
    await completeOAuth(user, 'discord', { id: '201', username: 'dino', displayName: 'Dino' });
    await app.email.sendVerificationCode('dino@example.test');

    const submit = await user.post('/oauth/invite', {
        email: 'dino@example.test',
        emailCode: app.email.lastCodeFor('dino@example.test'),
    });

    assert.equal(typeof submit.data.generatedPassword, 'string');
    const status = await user.get('/api/user/status');
    assert.equal(status.status, 200);
    assert.equal(status.data.generatedPassword, undefined);
});

test('OAuth 直接回调注册后，选服页只有第一次查询用户状态时拿到随机密码', async () => {
    await addServer(app);
    const user = app.newSession();
    await completeOAuth(user, 'github', { id: '101', username: 'octo', displayName: 'Octo' });

    const first = await user.get('/api/user/status');
    const second = await user.get('/api/user/status');

    assert.equal(typeof first.data.generatedPassword, 'string');
    assert.equal(second.status, 200);
    assert.equal(second.data.generatedPassword, undefined);
});

test('选服完成后，SillyTavern 收到的就是注册时返回的随机密码', async () => {
    const server = await addServer(app);
    const manual = app.newSession();
    const oauthUser = app.newSession();

    const register = await manual.post('/register', { handle: 'alice', name: 'Alice' });
    await completeOAuth(oauthUser, 'github', { id: '101', username: 'octo', displayName: 'Octo' });
    const oauthPassword = (await oauthUser.get('/api/user/status')).data.generatedPassword;

    assert.equal((await manual.post('/api/users/bind-server', { serverId: server.id })).status, 200);
    assert.equal((await oauthUser.post('/api/users/bind-server', { serverId: server.id })).status, 200);

    const passwords = Object.fromEntries(
        app.sillyTavern.callsTo('registerUser').map(c => [c.handle, c.password]),
    );
    assert.equal(passwords.alice, register.data.generatedPassword);
    assert.equal(passwords.octo, oauthPassword);
});

test('远程注册完成后，不再返回随机密码', async () => {
    const server = await addServer(app);
    const user = app.newSession();
    await completeOAuth(user, 'github', { id: '101', username: 'octo', displayName: 'Octo' });

    await user.post('/api/users/bind-server', { serverId: server.id });

    const status = await user.get('/api/user/status');
    assert.equal(status.data.registrationStatus, 'active');
    assert.equal(status.data.generatedPassword, undefined);
});

test('注册和选服过程中，数据文件里都不出现明文密码', async () => {
    const server = await addServer(app);
    const manual = app.newSession();
    const generated = app.newSession();
    const oauthUser = app.newSession();

    await manual.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-own-secret' });
    const register = await generated.post('/register', { handle: 'bob', name: 'Bob' });
    await completeOAuth(oauthUser, 'github', { id: '101', username: 'octo', displayName: 'Octo' });
    const oauthPassword = (await oauthUser.get('/api/user/status')).data.generatedPassword;
    const secrets = ['alice-own-secret', register.data.generatedPassword, oauthPassword];

    for (const secret of secrets) {
        assert.ok(!dataDirContents().includes(secret), '选服前数据文件里出现了明文密码');
    }

    for (const session of [manual, generated, oauthUser]) {
        await session.post('/api/users/bind-server', { serverId: server.id });
    }

    for (const secret of secrets) {
        assert.ok(!dataDirContents().includes(secret), '选服后数据文件里出现了明文密码');
    }
});

test('手动用户用自己设的密码能登录，用错误密码不能登录', async () => {
    await addServer(app);
    await app.newSession().post('/register', { handle: 'alice', name: 'Alice', password: 'alice-own-secret' });

    const wrong = await app.newSession().post('/api/login', { handle: 'alice', password: 'not-the-password' });
    const right = await app.newSession().post('/api/login', { handle: 'alice', password: 'alice-own-secret' });

    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.success, false);
    assert.equal(right.status, 200);
    assert.equal(right.data.success, true);
});

test('数据文件里存有明文密码的老用户，启动后数据文件里不再有明文，原密码照样能登录', async () => {
    await app.close();
    app = await startTestApp({
        legacyUsers: [
            { handle: 'legacy', registrationMethod: 'manual', password: 'legacy-plain-secret' },
            { handle: 'pending', registrationMethod: 'manual', registrationStatus: 'pending_selection', password: 'pending-plain-secret' },
            { handle: 'old-oauth', registrationMethod: 'oauth:github', password: 'old-oauth-plain-secret' },
        ],
    });

    for (const secret of ['legacy-plain-secret', 'pending-plain-secret', 'old-oauth-plain-secret']) {
        assert.ok(!dataDirContents().includes(secret), `启动后数据文件里仍有明文密码 ${secret}`);
    }
    const right = await app.newSession().post('/api/login', { handle: 'legacy', password: 'legacy-plain-secret' });
    assert.equal(right.status, 200);
    const wrong = await app.newSession().post('/api/login', { handle: 'legacy', password: 'wrong' });
    assert.equal(wrong.status, 401);
});

test('OAuth 用户不能用本地密码登录', async () => {
    await addServer(app);
    const user = app.newSession();
    await completeOAuth(user, 'github', { id: '101', username: 'octo', displayName: 'Octo' });
    const password = (await user.get('/api/user/status')).data.generatedPassword;

    const login = await app.newSession().post('/api/login', { handle: 'octo', password });

    assert.equal(login.status, 403);
    assert.equal(login.data.success, false);
});

test('会话过期后重新登录的未选服手动用户，不用重新设置密码就能选服，SillyTavern 收到原密码', async () => {
    const server = await addServer(app);
    await app.newSession().post('/register', { handle: 'alice', name: 'Alice', password: 'alice-own-secret' });
    const later = app.newSession();
    const login = await later.post('/api/login', { handle: 'alice', password: 'alice-own-secret' });
    assert.equal(login.status, 200);

    const bind = await later.post('/api/users/bind-server', { serverId: server.id });

    assert.equal(bind.status, 200);
    const [call] = app.sillyTavern.callsTo('registerUser');
    assert.equal(call.handle, 'alice');
    assert.equal(call.password, 'alice-own-secret');
});

test('密码首尾的空格在注册和登录时一样被去掉', async () => {
    await addServer(app);
    await app.newSession().post('/register', { handle: 'alice', name: 'Alice', password: '  alice-own-secret  ' });

    const padded = await app.newSession().post('/api/login', { handle: 'alice', password: ' alice-own-secret ' });
    const bare = await app.newSession().post('/api/login', { handle: 'alice', password: 'alice-own-secret' });

    assert.equal(padded.status, 200);
    assert.equal(bare.status, 200);
});

test('会话过期后，OAuth 用户重新走一遍 OAuth 会拿到新的随机密码，并用它完成选服', async () => {
    const server = await addServer(app);
    const octo = { id: '101', username: 'octo', displayName: 'Octo' };
    const first = app.newSession();
    await completeOAuth(first, 'github', octo);
    const firstPassword = (await first.get('/api/user/status')).data.generatedPassword;

    const later = app.newSession();
    const callback = await completeOAuth(later, 'github', octo);
    assert.equal(callback.headers.get('location'), '/select-server');
    const newPassword = (await later.get('/api/user/status')).data.generatedPassword;
    assert.equal(typeof newPassword, 'string');
    assert.notEqual(newPassword, firstPassword);

    const bind = await later.post('/api/users/bind-server', { serverId: server.id });
    assert.equal(bind.status, 200);
    const [call] = app.sillyTavern.callsTo('registerUser');
    assert.equal(call.password, newPassword);
});

test('OAuth 验证页提交时账号已在别处建好但未选服，会拿到新的随机密码并能用它完成选服', async () => {
    await app.close();
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true' } });
    const server = await addServer(app);
    const dino = { id: '201', username: 'dino', displayName: 'Dino' };
    const earlier = app.newSession();
    const later = app.newSession();
    await completeOAuth(earlier, 'discord', dino);
    await completeOAuth(later, 'discord', dino);
    await app.email.sendVerificationCode('dino@example.test');
    const created = await later.post('/oauth/invite', {
        email: 'dino@example.test',
        emailCode: app.email.lastCodeFor('dino@example.test'),
    });
    assert.equal(created.data.success, true);

    const again = await earlier.post('/oauth/invite', { email: 'other@example.test', emailCode: 'whatever' });
    assert.equal(again.data.isAlreadyRegistered, true);
    const password = (await earlier.get('/api/user/status')).data.generatedPassword;
    assert.equal(typeof password, 'string');
    assert.notEqual(password, created.data.generatedPassword);

    const bind = await earlier.post('/api/users/bind-server', { serverId: server.id });
    assert.equal(bind.status, 200);
    const [call] = app.sillyTavern.callsTo('registerUser');
    assert.equal(call.password, password);
});

test('同一浏览器先注册再登录另一个账号时，不会把前一个账号的密码用于远程注册', async () => {
    const server = await addServer(app);
    await app.newSession().post('/register', { handle: 'bob', name: 'Bob', password: 'bob-own-secret' });
    const browser = app.newSession();
    await browser.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-own-secret' });
    await browser.post('/api/login', { handle: 'bob', password: 'bob-own-secret' });

    const bind = await browser.post('/api/users/bind-server', { serverId: server.id });

    assert.equal(bind.status, 200);
    const calls = app.sillyTavern.callsTo('registerUser');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].handle, 'bob');
    assert.equal(calls[0].password, 'bob-own-secret');
});
