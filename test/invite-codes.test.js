import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, loginAsAdmin, startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = null;
});

async function startWithInviteCodes(env = {}) {
    app = await startTestApp({ env: { REQUIRE_INVITE_CODE: 'true', ...env } });
    await addServer(app);
    return app;
}

/** 通过管理员接口生成一个邀请码，返回生成的码记录 */
async function createInviteCode({ maxUses = 1, expiresAt = null } = {}) {
    const admin = await loginAsAdmin(app);
    const res = await admin.post('/api/admin/invite-codes', { count: 1, maxUses, expiresAt });
    assert.equal(res.status, 200, res.text);
    return res.data.codes[0];
}

/** 通过管理员接口读取某个邀请码的当前状态 */
async function readInviteCode(code) {
    const admin = await loginAsAdmin(app);
    const res = await admin.get('/api/admin/invite-codes?limit=100');
    assert.equal(res.status, 200, res.text);
    return res.data.codes.find(c => c.code === code);
}

test('用有效邀请码手动注册，能进入选服页，邀请码已用次数加 1', async () => {
    await startWithInviteCodes();
    const { code } = await createInviteCode({ maxUses: 2 });
    const user = app.newSession();

    const register = await user.post('/register', {
        handle: 'alice', name: 'Alice', password: 'alice-password', inviteCode: code,
    });

    assert.equal(register.status, 201, register.text);
    assert.equal(register.data.success, true);
    const page = await user.get('/select-server');
    assert.equal(page.status, 200);
    assert.equal((await readInviteCode(code)).usedCount, 1);
});

test('用户名冲突导致注册失败时，邀请码不扣次数', async () => {
    await startWithInviteCodes();
    const { code } = await createInviteCode({ maxUses: 5 });
    await app.newSession().post('/register', {
        handle: 'alice', name: 'Alice', password: 'alice-password', inviteCode: code,
    });

    const conflict = await app.newSession().post('/register', {
        handle: 'alice', name: 'Another Alice', password: 'other-password', inviteCode: code,
    });

    assert.equal(conflict.status, 409, conflict.text);
    assert.equal((await readInviteCode(code)).usedCount, 1);
});

test('邮箱验证码错误导致注册失败时，邀请码不扣次数', async () => {
    await startWithInviteCodes({ REQUIRE_EMAIL_VERIFICATION: 'true' });
    const { code } = await createInviteCode();
    const user = app.newSession();
    await user.post('/api/email/send-code', { email: 'alice@example.test' });

    const register = await user.post('/register', {
        handle: 'alice',
        name: 'Alice',
        password: 'alice-password',
        inviteCode: code,
        email: 'alice@example.test',
        emailCode: '000000',
    });

    assert.equal(register.status, 400, register.text);
    assert.equal((await readInviteCode(code)).usedCount, 0);
});

test('两个请求同时使用只剩 1 次的邀请码，只有一个成功，另一个不留下本地档案', async () => {
    await startWithInviteCodes();
    const { code } = await createInviteCode({ maxUses: 1 });

    const [first, second] = await Promise.all([
        app.newSession().post('/register', { handle: 'alice', name: 'Alice', password: 'pw-alice', inviteCode: code }),
        app.newSession().post('/register', { handle: 'bob', name: 'Bob', password: 'pw-bob', inviteCode: code }),
    ]);

    const results = [first, second];
    const winners = results.filter(r => r.status === 201);
    const losers = results.filter(r => r.status !== 201);
    assert.equal(winners.length, 1, results.map(r => r.text).join('\n'));
    assert.equal(losers.length, 1);
    assert.equal(losers[0].status, 400);
    assert.match(losers[0].data.message, /邀请码已用完/);

    const admin = await loginAsAdmin(app);
    const users = (await admin.get('/api/admin/users?limit=100')).data.users.map(u => u.handle);
    assert.deepEqual(users, [winners[0].data.handle]);
    assert.equal((await readInviteCode(code)).usedCount, 1);
});

test('过期、停用、不存在的邀请码分别返回对应的错误，且不扣次数', async () => {
    await startWithInviteCodes();
    const DAY = 24 * 60 * 60 * 1000;
    const expiring = await createInviteCode({ expiresAt: new Date(app.clock.now() + DAY).toISOString() });
    const disabled = await createInviteCode();
    const admin = await loginAsAdmin(app);
    const toggle = await admin.patch(`/api/admin/invite-codes/${disabled.code}`, { isActive: false });
    assert.equal(toggle.status, 200, toggle.text);
    app.clock.advance(2 * DAY);

    const register = (handle, inviteCode) =>
        app.newSession().post('/register', { handle, name: handle, password: 'pw', inviteCode });

    const expiredRes = await register('alice', expiring.code);
    assert.equal(expiredRes.status, 400);
    assert.equal(expiredRes.data.message, '邀请码已过期');

    const disabledRes = await register('bob', disabled.code);
    assert.equal(disabledRes.status, 400);
    assert.equal(disabledRes.data.message, '邀请码已停用');

    const missingRes = await register('carol', 'NOSUCHCODE');
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.data.message, '邀请码不存在');

    assert.equal((await readInviteCode(expiring.code)).usedCount, 0);
    assert.equal((await readInviteCode(disabled.code)).usedCount, 0);
});

test('未开启邀请码时，用户提交的邀请码字段不会被保存', async () => {
    app = await startTestApp();
    await addServer(app);

    const register = await app.newSession().post('/register', {
        handle: 'alice', name: 'Alice', password: 'pw', inviteCode: '<img src=x onerror=alert(1)>',
    });

    assert.equal(register.status, 201, register.text);
    const admin = await loginAsAdmin(app);
    const [user] = (await admin.get('/api/admin/users')).data.users;
    assert.equal(user.handle, 'alice');
    assert.equal(user.inviteCode ?? null, null);
});

/** 走完 OAuth 授权和回调，停在邀请码/邮箱验证页，返回该会话 */
async function oauthUntilInvitePage(provider, user) {
    app.oauth.setNextUser(user);
    const session = app.newSession();
    const auth = await session.get(`/oauth/auth/${provider}`);
    const state = new URL(auth.headers.get('location')).searchParams.get('state');
    const callback = await session.get(`/oauth/callback/${provider}?code=fake-code&state=${state}`);
    assert.equal(callback.status, 302, callback.text);
    assert.equal(callback.headers.get('location'), '/oauth/invite');
    return session;
}

test('OAuth 验证页用有效邀请码注册，能进入选服页，邀请码已用次数加 1', async () => {
    await startWithInviteCodes();
    const { code } = await createInviteCode({ maxUses: 2 });
    const session = await oauthUntilInvitePage('github', { id: '42', username: 'octo', displayName: 'Octo' });

    const submit = await session.post('/oauth/invite', { inviteCode: code });

    assert.equal(submit.status, 200, submit.text);
    assert.equal(submit.data.success, true);
    assert.equal((await session.get('/select-server')).status, 200);
    assert.equal((await readInviteCode(code)).usedCount, 1);
});

test('OAuth 验证页提交无效或已用完的邀请码时返回对应错误，不留下本地档案', async () => {
    await startWithInviteCodes();
    const { code } = await createInviteCode({ maxUses: 1 });
    await app.newSession().post('/register', { handle: 'alice', name: 'Alice', password: 'pw', inviteCode: code });

    const usedUp = await (await oauthUntilInvitePage('github', { id: '42', username: 'octo', displayName: 'Octo' }))
        .post('/oauth/invite', { inviteCode: code });
    assert.equal(usedUp.status, 400, usedUp.text);
    assert.equal(usedUp.data.message, '邀请码已用完');

    const missing = await (await oauthUntilInvitePage('discord', { id: '7', username: 'disc', displayName: 'Disc' }))
        .post('/oauth/invite', { inviteCode: 'NOSUCHCODE' });
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.data.message, '邀请码不存在');

    const admin = await loginAsAdmin(app);
    const users = (await admin.get('/api/admin/users')).data.users.map(u => u.handle);
    assert.deepEqual(users, ['alice']);
    assert.equal((await readInviteCode(code)).usedCount, 1);
});

test('OAuth 验证页在未开启邀请码时，提交的邀请码字段不会被保存', async () => {
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true' } });
    await addServer(app);
    const session = await oauthUntilInvitePage('github', { id: '42', username: 'octo', displayName: 'Octo' });
    await session.post('/api/email/send-code', { email: 'octo@example.test' });

    const submit = await session.post('/oauth/invite', {
        inviteCode: 'ANYTHING',
        email: 'octo@example.test',
        emailCode: app.email.lastCodeFor('octo@example.test'),
    });

    assert.equal(submit.status, 200, submit.text);
    const admin = await loginAsAdmin(app);
    const [user] = (await admin.get('/api/admin/users')).data.users;
    assert.equal(user.handle, 'octo');
    assert.equal(user.inviteCode ?? null, null);
});

test('后台生成邀请码的接口返回生成的码本身：码、可用次数、过期时间', async () => {
    app = await startTestApp();
    const admin = await loginAsAdmin(app);

    const res = await admin.post('/api/admin/invite-codes', {
        count: 2, maxUses: 3, expiresAt: '2026-02-01T00:00:00.000Z',
    });

    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.codes.length, 2);
    for (const created of res.data.codes) {
        assert.match(created.code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
        assert.equal(created.maxUses, 3);
        assert.equal(created.expiresAt, '2026-02-01T00:00:00.000Z');
    }
    assert.notEqual(res.data.codes[0].code, res.data.codes[1].code);

    const listed = (await admin.get('/api/admin/invite-codes')).data.codes.map(c => c.code).sort();
    assert.deepEqual(listed, res.data.codes.map(c => c.code).sort());
});
