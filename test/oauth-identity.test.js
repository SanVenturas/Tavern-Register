import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
    addServer,
    currentHandle,
    loginAsAdmin,
    oauthLogin,
    seedLegacyUsers,
    startTestApp,
} from './helpers/harness.js';

describe('OAuth 按提供商 + 用户 ID 认人', () => {
    let app;
    let server;

    beforeEach(async () => {
        app = await startTestApp();
        server = await addServer(app);
    });

    afterEach(async () => {
        await app.close();
    });

    test('Discord 用户名与手动注册用户同名时，OAuth 得到带后缀的新账号而不是对方的会话', async () => {
        const alice = app.newSession();
        const register = await alice.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
        assert.equal(register.status, 201);

        const { session, callback } = await oauthLogin(app, 'discord', { id: '1001', username: 'alice', displayName: 'Mallory' });

        assert.equal(callback.status, 302);
        assert.equal(callback.headers.get('location'), '/select-server');
        const handle = await currentHandle(session);
        assert.notEqual(handle, 'alice');
        assert.match(handle, /^alice-\d+$/);
    });

    test('从 SillyTavern 同步进来的用户不会被同名 OAuth 接管', async () => {
        app.sillyTavern.addExistingUser(server.url, 'bob');
        const admin = await loginAsAdmin(app);
        const sync = await admin.post('/api/admin/users/sync', {});
        assert.equal(sync.data.summary.added, 1);

        const { session } = await oauthLogin(app, 'github', { id: '2002', username: 'bob', displayName: 'Bob?' });

        const handle = await currentHandle(session);
        assert.notEqual(handle, 'bob');
        assert.match(handle, /^bob-\d+$/);
    });

    test('同一个第三方账号改名后再登录，进入的仍是原账号', async () => {
        const first = await oauthLogin(app, 'discord', { id: '3003', username: 'carol', displayName: 'Carol' });
        assert.equal(await currentHandle(first.session), 'carol');

        const { session, callback } = await oauthLogin(app, 'discord', { id: '3003', username: 'carol-renamed', displayName: 'Carol' });

        assert.equal(callback.status, 302);
        assert.equal(callback.headers.get('location'), '/select-server');
        assert.equal(await currentHandle(session), 'carol');
    });

    test('不同提供商下同 ID 的用户不会互相登录', async () => {
        const discord = await oauthLogin(app, 'discord', { id: '4004', username: 'dave', displayName: 'Dave' });
        assert.equal(await currentHandle(discord.session), 'dave');

        const { session } = await oauthLogin(app, 'github', { id: '4004', username: 'erin', displayName: 'Erin' });

        assert.equal(await currentHandle(session), 'erin');
    });

    test('同一新用户名被多个第三方账号占用时，后缀依次递增且互不登录', async () => {
        const first = await oauthLogin(app, 'discord', { id: '5001', username: 'frank', displayName: 'Frank' });
        const second = await oauthLogin(app, 'github', { id: '5002', username: 'frank', displayName: 'Frank' });
        const third = await oauthLogin(app, 'linuxdo', { id: '5003', username: 'frank', displayName: 'Frank' });

        const handles = [
            await currentHandle(first.session),
            await currentHandle(second.session),
            await currentHandle(third.session),
        ];
        assert.equal(new Set(handles).size, 3);
        assert.equal(handles[0], 'frank');
    });
});

describe('开启邮箱验证时的 OAuth 验证页', () => {
    let emailApp;

    beforeEach(async () => {
        emailApp = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true' } });
        await addServer(emailApp);
    });

    afterEach(async () => {
        await emailApp.close();
    });

    async function verifyEmail(session, address) {
        const send = await session.post('/api/email/send-code', { email: address });
        assert.equal(send.status, 200);
        return session.post('/oauth/invite', { email: address, emailCode: emailApp.email.lastCodeFor(address) });
    }

    test('同名的已有用户不会被接管，验证后得到带后缀的新账号', async () => {
        const alice = emailApp.newSession();
        await alice.post('/api/email/send-code', { email: 'alice@example.test' });
        const register = await alice.post('/register', {
            handle: 'alice',
            name: 'Alice',
            password: 'alice-password',
            email: 'alice@example.test',
            emailCode: emailApp.email.lastCodeFor('alice@example.test'),
        });
        assert.equal(register.status, 201);

        const { session, callback } = await oauthLogin(emailApp, 'discord', { id: '1001', username: 'alice', displayName: 'Mallory' });
        assert.equal(callback.headers.get('location'), '/oauth/invite');

        const verify = await verifyEmail(session, 'mallory@example.test');

        assert.equal(verify.status, 200);
        assert.equal(verify.data.success, true);
        assert.match(verify.data.handle, /^alice-\d+$/);
        assert.equal(await currentHandle(session), verify.data.handle);
    });

    test('经验证页注册的第三方账号改名后再登录，直接进入原账号', async () => {
        const first = await oauthLogin(emailApp, 'linuxdo', { id: '6006', username: 'grace', displayName: 'Grace' });
        assert.equal(first.callback.headers.get('location'), '/oauth/invite');
        const verify = await verifyEmail(first.session, 'grace@example.test');
        assert.equal(verify.data.handle, 'grace');

        const { session, callback } = await oauthLogin(emailApp, 'linuxdo', { id: '6006', username: 'grace-hopper', displayName: 'Grace' });

        assert.equal(callback.headers.get('location'), '/select-server');
        assert.equal(await currentHandle(session), 'grace');
    });
});

describe('旧数据迁移：没有 oauthId 的旧 OAuth 用户', () => {
    let legacyApp;

    beforeEach(async () => {
        legacyApp = await startTestApp();
        await addServer(legacyApp);
        seedLegacyUsers(legacyApp, [
            { handle: 'henry', registrationMethod: 'oauth:discord', password: '123456' },
            { handle: 'ivy', registrationMethod: 'oauth:github', password: '123456' },
            { handle: 'jack', registrationMethod: 'oauth:discord', oauthProvider: 'discord', oauthId: '9009', password: '123456' },
            { handle: 'kate', registrationMethod: 'manual', password: 'kate-password' },
        ]);
    });

    afterEach(async () => {
        await legacyApp.close();
    });

    test('同一提供商且规范化后用户名一致时，补写 oauthId 并登录；之后改名也能进入', async () => {
        const first = await oauthLogin(legacyApp, 'discord', { id: '7007', username: 'Henry', displayName: 'Henry' });
        assert.equal(first.callback.headers.get('location'), '/select-server');
        assert.equal(await currentHandle(first.session), 'henry');

        const renamed = await oauthLogin(legacyApp, 'discord', { id: '7007', username: 'henry-the-eighth', displayName: 'Henry' });
        assert.equal(await currentHandle(renamed.session), 'henry');
    });

    test('补写过 oauthId 后，同名的另一个第三方账号不能再登录进去', async () => {
        await oauthLogin(legacyApp, 'discord', { id: '7007', username: 'henry', displayName: 'Henry' });

        const { session } = await oauthLogin(legacyApp, 'discord', { id: '7777', username: 'henry', displayName: 'Impostor' });

        assert.match(await currentHandle(session), /^henry-\d+$/);
    });

    test('提供商不同时不迁移，得到带后缀的新账号', async () => {
        const { session } = await oauthLogin(legacyApp, 'discord', { id: '8008', username: 'ivy', displayName: 'Ivy?' });

        assert.match(await currentHandle(session), /^ivy-\d+$/);
    });

    test('已绑定其他 oauthId 的用户不会被同名账号接管', async () => {
        const { session } = await oauthLogin(legacyApp, 'discord', { id: '9999', username: 'jack', displayName: 'Jack?' });

        assert.match(await currentHandle(session), /^jack-\d+$/);
    });

    test('手动注册的旧用户不会被同名 OAuth 接管', async () => {
        const { session } = await oauthLogin(legacyApp, 'github', { id: '1234', username: 'kate', displayName: 'Kate?' });

        assert.match(await currentHandle(session), /^kate-\d+$/);
    });
});
