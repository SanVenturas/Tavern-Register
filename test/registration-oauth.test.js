import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRegistration, EntryOutcome, FailureReason } from '../src/registration.js';
import { DataStore } from '../src/dataStore.js';
import { InviteCodeService } from '../src/inviteCodeService.js';
import { loadConfig } from '../src/config.js';
import { verifyPassword } from '../src/passwords.js';
import { createFakeClock, createFakeEmailService, createFakeSillyTavern } from './helpers/fakes.js';
import { writeLegacyUsers } from './helpers/harness.js';

const IP = '203.0.113.5';
const OTHER_IP = '203.0.113.6';

let dataDir;
let auditLines;

beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-registration-oauth-'));
    // 审计日志直接写控制台：收集起来供断言，同时不让中文日志混进 node --test 的 stdout 结果通道
    auditLines = [];
    mock.method(console, 'info', (line) => auditLines.push(line));
});

afterEach(() => {
    mock.restoreAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

/**
 * 用临时目录里的数据存储和现有的 fake 组装一个注册 module。
 * env：额外的配置项（例如 REQUIRE_INVITE_CODE）。
 */
function setup({ env = {}, servers = [{}] } = {}) {
    const config = loadConfig({
        ADMIN_PANEL_PASSWORD: 'test-admin-password',
        SESSION_SECRET: 'test-session-secret',
        DATA_DIR: dataDir,
        ...env,
    });
    const clock = createFakeClock();
    const dataStore = new DataStore(dataDir, clock);
    const inviteCodeService = new InviteCodeService(dataStore);
    const emailService = createFakeEmailService();
    for (const server of servers) {
        dataStore.addServer({
            name: 'Test Server',
            url: 'http://sillytavern.test:8000',
            admin_username: 'st-admin',
            admin_password: 'st-admin-password',
            ...server,
        });
    }
    const registration = createRegistration({
        dataStore,
        inviteCodeService,
        emailService,
        createSillyTavernClient: createFakeSillyTavern().factory,
        clock,
        config,
    });
    return { registration, dataStore, inviteCodeService, emailService, clock };
}

function identity(overrides = {}) {
    return { provider: 'github', oauthId: '42', username: 'octo', displayName: 'Octo', ...overrides };
}

test('第三方身份进入：没有账号且不要求注册凭证时直接建档，账号待选服，本地只保存生成密码的哈希', () => {
    const { registration, dataStore } = setup();

    const result = registration.enterWithThirdPartyIdentity(identity(), IP);

    assert.equal(result.ok, true);
    assert.equal(result.outcome, EntryOutcome.REGISTERED);
    assert.equal(result.account.handle, 'octo');
    assert.equal(typeof result.password, 'string');
    assert.ok(result.password.length >= 12);
    const stored = dataStore.getUserByHandle('octo');
    assert.equal(stored.registrationStatus, 'pending_selection');
    assert.equal(stored.name, 'Octo');
    assert.equal(stored.ip, IP);
    assert.equal(stored.registrationMethod, 'oauth:github');
    assert.equal(stored.oauthProvider, 'github');
    assert.equal(stored.oauthId, '42');
    assert.equal(stored.email, null);
    assert.equal(stored.inviteCode, null);
    assert.ok(verifyPassword(result.password, stored.password));
});

test('第三方身份进入：已有已开通的账号时直接登录，不建新档、不生成密码', () => {
    const { registration, dataStore } = setup();
    const first = registration.enterWithThirdPartyIdentity(identity(), IP);
    dataStore.updateUser(first.account.handle, { registrationStatus: 'active' });
    const hashBefore = dataStore.getUserByHandle('octo').password;

    const result = registration.enterWithThirdPartyIdentity(identity({ username: 'octo-renamed' }), OTHER_IP);

    assert.equal(result.ok, true);
    assert.equal(result.outcome, EntryOutcome.SIGNED_IN);
    assert.equal(result.account.handle, 'octo');
    assert.equal(result.password, undefined);
    assert.equal(dataStore.getUsers().length, 1);
    assert.equal(dataStore.getUserByHandle('octo').password, hashBefore);
});

test('第三方身份进入：已有待选服的账号时直接登录，重新生成一个随机密码，本地哈希同步更新', () => {
    const { registration, dataStore } = setup();
    const first = registration.enterWithThirdPartyIdentity(identity(), IP);

    const result = registration.enterWithThirdPartyIdentity(identity(), IP);

    assert.equal(result.ok, true);
    assert.equal(result.outcome, EntryOutcome.SIGNED_IN);
    assert.equal(result.account.handle, 'octo');
    assert.equal(typeof result.password, 'string');
    assert.ok(result.password.length >= 12);
    assert.notEqual(result.password, first.password);
    const stored = dataStore.getUserByHandle('octo');
    assert.ok(verifyPassword(result.password, stored.password));
    assert.ok(!verifyPassword(first.password, stored.password));
    assert.equal(dataStore.getUsers().length, 1);
});

test('第三方身份进入：新身份遇到没有开放的服务器或 IP 名额已用完时不建档；同时触发时先报没有开放的服务器', () => {
    const { registration, dataStore } = setup({ env: { ENABLE_IP_LIMIT: 'true' } });
    registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);

    const ipUsed = registration.enterWithThirdPartyIdentity(identity(), IP);
    assert.equal(ipUsed.ok, false);
    assert.equal(ipUsed.reason, FailureReason.IP_LIMIT_REACHED);

    for (const server of dataStore.getServers()) {
        dataStore.updateServer(server.id, { registrationPaused: true });
    }
    const both = registration.enterWithThirdPartyIdentity(identity(), IP);
    assert.equal(both.ok, false);
    assert.equal(both.reason, FailureReason.NO_OPEN_SERVER);
    assert.deepEqual(dataStore.getUsers().map(u => u.handle), ['alice']);
});

test('第三方身份进入：已有账号时不检查闸门，没有开放的服务器、IP 名额已用完也能直接登录', () => {
    const { registration, dataStore } = setup({ env: { ENABLE_IP_LIMIT: 'true' } });
    registration.enterWithThirdPartyIdentity(identity(), IP);
    for (const server of dataStore.getServers()) {
        dataStore.updateServer(server.id, { registrationPaused: true });
    }

    const result = registration.enterWithThirdPartyIdentity(identity(), IP);

    assert.equal(result.ok, true);
    assert.equal(result.outcome, EntryOutcome.SIGNED_IN);
});

const INVITE_ONLY = { REQUIRE_INVITE_CODE: 'true' };
const EMAIL_ONLY = { REQUIRE_EMAIL_VERIFICATION: 'true' };

test('第三方身份进入：系统要求注册凭证时不建档，返回要暂存的补交凭证数据', () => {
    for (const env of [INVITE_ONLY, EMAIL_ONLY]) {
        const { registration, dataStore } = setup({ env });

        const result = registration.enterWithThirdPartyIdentity(identity({ oauthId: 42 }), IP);

        assert.equal(result.ok, true);
        assert.equal(result.outcome, EntryOutcome.NEEDS_CREDENTIALS);
        assert.deepEqual(result.submission, {
            provider: 'github', oauthId: '42', username: 'octo', displayName: 'Octo', ip: IP,
        });
        assert.equal(result.account, undefined);
        assert.deepEqual(dataStore.getUsers(), []);
    }
});

test('第三方身份进入：要求注册凭证时也先检查服务器和 IP 名额，没过就不让去补交凭证', () => {
    const { registration, dataStore } = setup({ env: { ...INVITE_ONLY, ENABLE_IP_LIMIT: 'true' } });
    dataStore.recordUser({ handle: 'alice', name: 'Alice', ip: IP, registrationMethod: 'manual', registrationStatus: 'pending_selection' });

    const ipUsed = registration.enterWithThirdPartyIdentity(identity(), IP);
    assert.equal(ipUsed.reason, FailureReason.IP_LIMIT_REACHED);

    for (const server of dataStore.getServers()) {
        dataStore.updateServer(server.id, { registrationPaused: true });
    }
    const noServer = registration.enterWithThirdPartyIdentity(identity(), OTHER_IP);
    assert.equal(noServer.reason, FailureReason.NO_OPEN_SERVER);
});

test('第三方身份建档：第三方用户名已被占用（不论被谁占用）时，自动加数字后缀，不会进入对方的账号', () => {
    const { registration, dataStore } = setup();
    registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);
    dataStore.recordUser({ handle: 'bob', name: 'bob', registrationMethod: 'synced', registrationStatus: 'active' });

    const alice = registration.enterWithThirdPartyIdentity(identity({ provider: 'discord', oauthId: '1001', username: 'alice' }), IP);
    const bob = registration.enterWithThirdPartyIdentity(identity({ oauthId: '2002', username: 'bob' }), IP);

    assert.equal(alice.outcome, EntryOutcome.REGISTERED);
    assert.equal(alice.account.handle, 'alice-2');
    assert.equal(bob.outcome, EntryOutcome.REGISTERED);
    assert.equal(bob.account.handle, 'bob-2');
});

test('第三方身份建档：同一个用户名被多个第三方身份使用时，后缀依次递增', () => {
    const { registration } = setup();

    const handles = ['discord', 'github', 'linuxdo'].map((provider, i) =>
        registration.enterWithThirdPartyIdentity(identity({ provider, oauthId: `500${i}`, username: 'frank' }), IP).account.handle);

    assert.deepEqual(handles, ['frank', 'frank-2', 'frank-3']);
});

test('第三方身份按提供商 + 提供商用户 ID 认人：不同提供商下同一个 ID 是不同的账号', () => {
    const { registration } = setup();

    const discord = registration.enterWithThirdPartyIdentity(identity({ provider: 'discord', oauthId: '4004', username: 'dave' }), IP);
    const github = registration.enterWithThirdPartyIdentity(identity({ provider: 'github', oauthId: '4004', username: 'erin' }), IP);

    assert.equal(discord.account.handle, 'dave');
    assert.equal(github.outcome, EntryOutcome.REGISTERED);
    assert.equal(github.account.handle, 'erin');
});

test('第三方身份建档：用户名由第三方用户名规范化而来；没有显示名时用第三方用户名，都没有时用 ID 生成', () => {
    const { registration } = setup();

    const named = registration.enterWithThirdPartyIdentity(identity({ oauthId: '1', username: 'Octo Cat', displayName: '' }), IP);
    const anonymous = registration.enterWithThirdPartyIdentity(
        { provider: 'github', oauthId: '1234567890', username: '', displayName: '' }, IP);

    assert.equal(named.account.handle, 'octo-cat');
    assert.equal(named.account.name, 'Octo Cat');
    assert.equal(anonymous.account.handle, '1234567890');
    assert.equal(anonymous.account.name, '用户_12345678');
});

describe('旧数据：没有提供商用户 ID 的第三方登录账号', () => {
    function setupWithLegacyUsers() {
        const context = setup();
        writeLegacyUsers(dataDir, [
            { handle: 'henry', registrationMethod: 'oauth:discord', password: 'x' },
            { handle: 'ivy', registrationMethod: 'oauth:github', password: 'x' },
            { handle: 'jack', registrationMethod: 'oauth:discord', oauthProvider: 'discord', oauthId: '9009', password: 'x' },
            { handle: 'kate', registrationMethod: 'manual', password: 'x' },
        ]);
        return context;
    }

    test('同一提供商且规范化后用户名一致时，关联到原账号并补写提供商用户 ID；之后改名也能进入', () => {
        const { registration, dataStore } = setupWithLegacyUsers();

        const first = registration.enterWithThirdPartyIdentity(identity({ provider: 'discord', oauthId: '7007', username: 'Henry' }), IP);
        const renamed = registration.enterWithThirdPartyIdentity(identity({ provider: 'discord', oauthId: '7007', username: 'henry-the-eighth' }), IP);

        assert.equal(first.outcome, EntryOutcome.SIGNED_IN);
        assert.equal(first.account.handle, 'henry');
        assert.equal(dataStore.getUserByHandle('henry').oauthId, '7007');
        assert.equal(renamed.outcome, EntryOutcome.SIGNED_IN);
        assert.equal(renamed.account.handle, 'henry');
    });

    test('关联过之后，同名的另一个第三方身份得到带后缀的新账号', () => {
        const { registration } = setupWithLegacyUsers();
        registration.enterWithThirdPartyIdentity(identity({ provider: 'discord', oauthId: '7007', username: 'henry' }), IP);

        const impostor = registration.enterWithThirdPartyIdentity(identity({ provider: 'discord', oauthId: '7777', username: 'henry' }), IP);

        assert.equal(impostor.outcome, EntryOutcome.REGISTERED);
        assert.equal(impostor.account.handle, 'henry-2');
    });

    test('提供商不同、原账号已绑定别的 ID、或原账号是手动注册时都不关联，得到带后缀的新账号', () => {
        const { registration } = setupWithLegacyUsers();

        const cases = [
            [identity({ provider: 'discord', oauthId: '8008', username: 'ivy' }), 'ivy-2'],
            [identity({ provider: 'discord', oauthId: '9999', username: 'jack' }), 'jack-2'],
            [identity({ provider: 'github', oauthId: '1234', username: 'kate' }), 'kate-2'],
        ];
        for (const [thirdParty, handle] of cases) {
            const result = registration.enterWithThirdPartyIdentity(thirdParty, IP);
            assert.equal(result.outcome, EntryOutcome.REGISTERED);
            assert.equal(result.account.handle, handle);
        }
    });
});

test('第三方身份建档成功输出一条审计日志：时间取自注入的时钟，记下 IP、提供商、用户名、邮箱、邀请码', () => {
    const { registration, clock } = setup();
    clock.advance(90 * 60 * 1000);

    registration.enterWithThirdPartyIdentity(identity(), IP);
    registration.enterWithThirdPartyIdentity(identity(), IP);

    assert.deepEqual(auditLines, [
        `[OAuth注册审计] 时间 2026-01-01T01:30:00.000Z，IP ${IP}，提供商 github，用户名 octo，邮箱 无，邀请码 无`,
    ]);
});
