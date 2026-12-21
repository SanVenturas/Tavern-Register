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
