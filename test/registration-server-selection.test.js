import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRegistration, FailureReason } from '../src/registration.js';
import { DataStore } from '../src/dataStore.js';
import { InviteCodeService } from '../src/inviteCodeService.js';
import { loadConfig } from '../src/config.js';
import { oauthFields } from '../src/oauthIdentity.js';
import { hashPassword, verifyPassword } from '../src/passwords.js';
import { createFakeClock, createFakeEmailService, createFakeSillyTavern } from './helpers/fakes.js';

const IP = '203.0.113.5';

let dataDir;

beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-server-selection-'));
    // 建档审计日志、开号失败日志不混进测试输出
    mock.method(console, 'info', () => {});
    mock.method(console, 'error', () => {});
});

afterEach(() => {
    mock.restoreAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

/** 用临时目录里的数据存储和现有的 fake 组装一个注册 module，预先放一台开放注册的服务器 */
function setup() {
    const config = loadConfig({
        ADMIN_PANEL_PASSWORD: 'test-admin-password',
        SESSION_SECRET: 'test-session-secret',
        DATA_DIR: dataDir,
    });
    const clock = createFakeClock();
    const dataStore = new DataStore(dataDir, clock);
    const sillyTavern = createFakeSillyTavern();
    const server = addServer(dataStore, { url: 'http://st-one.test:8000' });
    const registration = createRegistration({
        dataStore,
        inviteCodeService: new InviteCodeService(dataStore),
        emailService: createFakeEmailService(),
        createSillyTavernClient: sillyTavern.factory,
        clock,
        config,
    });
    return { registration, dataStore, sillyTavern, server };
}

function addServer(dataStore, { url = 'http://st-two.test:8000', ...updates } = {}) {
    const { id } = dataStore.addServer({ name: 'Test Server', url, admin_username: 'st-admin', admin_password: 'st-admin-password' });
    return dataStore.updateServer(id, updates);
}

/** 手动建档一个待选服账号 */
function registerManually(registration, fields = {}) {
    const result = registration.registerManually({ handle: 'alice', name: 'Alice', password: 'alice-password', ...fields }, IP);
    assert.equal(result.ok, true);
    return result.account;
}

test('选服成功：在服务器上用暂存的密码开号，账号记下服务器并变为已开通，返回登录地址', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const account = registerManually(registration);

    const result = await registration.selectServer({ account, serverId: server.id, stashedPassword: 'alice-password' });

    assert.equal(result.ok, true);
    assert.equal(result.loginUrl, 'http://st-one.test:8000/login');
    assert.deepEqual(
        sillyTavern.callsTo('registerUser'),
        [{ method: 'registerUser', serverUrl: 'http://st-one.test:8000', handle: 'alice', name: 'Alice', password: 'alice-password', email: null }],
    );
    const stored = dataStore.getUserByHandle('alice');
    assert.equal(stored.registrationStatus, 'active');
    assert.equal(stored.serverId, server.id);
    assert.ok(verifyPassword('alice-password', stored.password));
});

test('服务器开号失败时返回开号失败并附上 SillyTavern 给的原因，账号保持待选服，换一台服务器重试能成功', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const other = addServer(dataStore, { url: 'http://st-two.test:8000' });
    const account = registerManually(registration);
    sillyTavern.addExistingUser('http://st-one.test:8000', 'alice');

    const failed = await registration.selectServer({ account, serverId: server.id, stashedPassword: 'alice-password' });

    assert.equal(failed.ok, false);
    assert.equal(failed.reason, FailureReason.SERVER_REGISTER_FAILED);
    assert.equal(failed.message, '注册失败: 该用户已存在');
    const stored = dataStore.getUserByHandle('alice');
    assert.equal(stored.registrationStatus, 'pending_selection');
    assert.equal(stored.serverId, null);

    const retried = await registration.selectServer({ account, serverId: other.id, stashedPassword: 'alice-password' });

    assert.equal(retried.ok, true);
    assert.equal(retried.loginUrl, 'http://st-two.test:8000/login');
    assert.equal(dataStore.getUserByHandle('alice').serverId, other.id);
    assert.deepEqual(sillyTavern.callsTo('registerUser').map(c => [c.serverUrl, c.password]), [
        ['http://st-one.test:8000', 'alice-password'],
        ['http://st-two.test:8000', 'alice-password'],
    ]);
});

test('已开通的账号再次选服返回账号已开通，不会在第二台服务器上再开一个号', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const other = addServer(dataStore);
    const account = registerManually(registration);
    assert.equal((await registration.selectServer({ account, serverId: server.id, stashedPassword: 'alice-password' })).ok, true);

    const again = await registration.selectServer({
        account: dataStore.getUserByHandle('alice'), serverId: other.id, stashedPassword: 'alice-password',
    });

    assert.equal(again.ok, false);
    assert.equal(again.reason, FailureReason.ALREADY_PROVISIONED);
    assert.equal(again.message, '该用户已激活');
    assert.equal(sillyTavern.callsTo('registerUser').length, 1);
    assert.equal(dataStore.getUserByHandle('alice').serverId, server.id);
});

test('目标服务器不存在或已停用时返回服务器不可用；暂停注册时返回服务器暂停注册；都不开号，账号保持待选服', async () => {
    const { registration, dataStore, sillyTavern } = setup();
    const inactive = addServer(dataStore, { isActive: false });
    const paused = addServer(dataStore, { registrationPaused: true });
    const account = registerManually(registration);

    const missing = await registration.selectServer({ account, serverId: 999, stashedPassword: 'alice-password' });
    const stopped = await registration.selectServer({ account, serverId: inactive.id, stashedPassword: 'alice-password' });
    const pausedResult = await registration.selectServer({ account, serverId: paused.id, stashedPassword: 'alice-password' });

    for (const result of [missing, stopped]) {
        assert.equal(result.ok, false);
        assert.equal(result.reason, FailureReason.SERVER_UNAVAILABLE);
        assert.equal(result.message, '服务器不存在或不可用');
    }
    assert.equal(pausedResult.ok, false);
    assert.equal(pausedResult.reason, FailureReason.SERVER_REGISTRATION_PAUSED);
    assert.equal(pausedResult.message, '该服务器已暂停注册，无法绑定新用户');
    assert.deepEqual(sillyTavern.callsTo('registerUser'), []);
    assert.equal(dataStore.getUserByHandle('alice').registrationStatus, 'pending_selection');
});

test('没有选择服务器时返回输入不合法', async () => {
    const { registration, sillyTavern } = setup();
    const account = registerManually(registration);

    for (const serverId of [undefined, null, '']) {
        const result = await registration.selectServer({ account, serverId, stashedPassword: 'alice-password' });

        assert.equal(result.ok, false);
        assert.equal(result.reason, FailureReason.INVALID_INPUT);
        assert.equal(result.message, '请选择一个服务器');
    }
    assert.deepEqual(sillyTavern.callsTo('registerUser'), []);
});

test('会话里没有暂存密码时，手动建档的账号需要重设密码，第三方登录的账号需要重走第三方登录；都不开号', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const manual = registerManually(registration);
    const oauthAccount = dataStore.recordUser({
        handle: 'octo', name: 'Octo', ip: IP, password: hashPassword('oauth-generated'), ...oauthFields('github', '101'),
    });

    const needsPassword = await registration.selectServer({ account: manual, serverId: server.id });
    const blankPassword = await registration.selectServer({ account: manual, serverId: server.id, newPassword: '   ' });
    const needsOAuth = await registration.selectServer({ account: oauthAccount, serverId: server.id, newPassword: 'chosen-by-user' });

    for (const result of [needsPassword, blankPassword]) {
        assert.equal(result.ok, false);
        assert.equal(result.reason, FailureReason.NEEDS_PASSWORD);
        assert.equal(result.message, '会话已过期，请重新设置密码后再选择服务器');
    }
    assert.equal(needsOAuth.ok, false);
    assert.equal(needsOAuth.reason, FailureReason.NEEDS_OAUTH);
    assert.equal(needsOAuth.message, '会话已过期，请重新通过第三方登录完成注册');
    assert.deepEqual(sillyTavern.callsTo('registerUser'), []);
});

test('会话过期后手动建档的账号重设密码再选服：用新密码开号，本地哈希同步更新', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const account = registerManually(registration, { password: 'old-password' });

    const result = await registration.selectServer({ account, serverId: server.id, newPassword: '  new-password  ' });

    assert.equal(result.ok, true);
    assert.equal(sillyTavern.callsTo('registerUser')[0].password, 'new-password');
    const stored = dataStore.getUserByHandle('alice');
    assert.equal(stored.registrationStatus, 'active');
    assert.ok(verifyPassword('new-password', stored.password));
    assert.ok(!verifyPassword('old-password', stored.password));
});

test('重设密码后开号失败时，本地哈希不变', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const account = registerManually(registration, { password: 'old-password' });
    sillyTavern.addExistingUser('http://st-one.test:8000', 'alice');

    const result = await registration.selectServer({ account, serverId: server.id, newPassword: 'new-password' });

    assert.equal(result.reason, FailureReason.SERVER_REGISTER_FAILED);
    assert.ok(verifyPassword('old-password', dataStore.getUserByHandle('alice').password));
});

test('有暂存密码时用暂存的密码开号，忽略请求里重设的密码，本地哈希不变', async () => {
    const { registration, dataStore, sillyTavern, server } = setup();
    const account = registerManually(registration);

    await registration.selectServer({ account, serverId: server.id, stashedPassword: 'alice-password', newPassword: 'ignored' });

    assert.equal(sillyTavern.callsTo('registerUser')[0].password, 'alice-password');
    assert.ok(verifyPassword('alice-password', dataStore.getUserByHandle('alice').password));
});

test('重设的密码超过 128 个字符时返回输入不合法，不开号', async () => {
    const { registration, sillyTavern, server } = setup();
    const account = registerManually(registration);

    const result = await registration.selectServer({ account, serverId: server.id, newPassword: 'x'.repeat(129) });

    assert.equal(result.ok, false);
    assert.equal(result.reason, FailureReason.INVALID_INPUT);
    assert.equal(result.message, '密码过长（最多 128 个字符）');
    assert.deepEqual(sillyTavern.callsTo('registerUser'), []);
});
