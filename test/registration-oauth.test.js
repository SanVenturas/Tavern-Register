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

test('第三方身份由提供商 + 提供商用户 ID 组成：不同提供商下同一个 ID 是不同的第三方身份，对应不同的账号', () => {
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

/** 走一遍第三方身份进入，拿到要暂存的补交凭证数据 */
function submissionFor(registration, thirdParty = identity(), ip = IP) {
    const entered = registration.enterWithThirdPartyIdentity(thirdParty, ip);
    assert.equal(entered.outcome, EntryOutcome.NEEDS_CREDENTIALS);
    return entered.submission;
}

function createInviteCode(inviteCodeService, options = {}) {
    const [{ code }] = inviteCodeService.createInviteCodes({ count: 1, maxUses: 1, ...options });
    return code;
}

function usedCountOf(dataStore, code) {
    return dataStore.getInviteCodes().find(c => c.code === code).usedCount;
}

test('补交凭证建档：用有效邀请码建档，账号待选服并记下第三方身份，邀请码已用次数加 1，返回生成的密码', () => {
    const { registration, dataStore, inviteCodeService } = setup({ env: INVITE_ONLY });
    const code = createInviteCode(inviteCodeService, { maxUses: 2 });
    const submission = submissionFor(registration);

    const result = registration.registerWithSubmittedCredentials(submission, { inviteCode: ` ${code.toLowerCase()} ` });

    assert.equal(result.ok, true);
    assert.equal(result.outcome, EntryOutcome.REGISTERED);
    assert.equal(result.account.handle, 'octo');
    const stored = dataStore.getUserByHandle('octo');
    assert.equal(stored.registrationStatus, 'pending_selection');
    assert.equal(stored.name, 'Octo');
    assert.equal(stored.ip, IP);
    assert.equal(stored.oauthProvider, 'github');
    assert.equal(stored.oauthId, '42');
    assert.equal(stored.inviteCode, code);
    assert.ok(verifyPassword(result.password, stored.password));
    assert.equal(usedCountOf(dataStore, code), 1);
});

test('补交凭证建档：暂存的补交凭证数据已失效（会话里没有）时返回补交凭证已失效', () => {
    const { registration, dataStore } = setup({ env: INVITE_ONLY });

    const result = registration.registerWithSubmittedCredentials(null, { inviteCode: 'ANYTHING' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, FailureReason.CREDENTIALS_SUBMISSION_EXPIRED);
    assert.equal(result.message, '会话已过期，请重新登录');
    assert.deepEqual(dataStore.getUsers(), []);
});

test('补交凭证建档：重新检查全部闸门；同时触发多道时报错顺序与手动建档一致（服务器 → IP 名额 → 邀请码 → 邮箱验证码）', async () => {
    const { registration, dataStore, inviteCodeService, emailService } = setup({
        env: { REQUIRE_INVITE_CODE: 'true', REQUIRE_EMAIL_VERIFICATION: 'true', ENABLE_IP_LIMIT: 'true' },
    });
    const code = createInviteCode(inviteCodeService);
    const submission = submissionFor(registration);
    await emailService.sendVerificationCode('octo@example.test');
    const emailCode = emailService.lastCodeFor('octo@example.test');
    // 停在补交凭证页期间，同一 IP 用掉了名额，服务器也都暂停了注册
    dataStore.recordUser({ handle: 'alice', name: 'Alice', ip: IP, registrationMethod: 'manual', registrationStatus: 'pending_selection' });
    for (const server of dataStore.getServers()) {
        dataStore.updateServer(server.id, { registrationPaused: true });
    }
    const bad = { inviteCode: 'NOSUCHCODE', email: 'octo@example.test', emailCode: '000000' };

    assert.equal(registration.registerWithSubmittedCredentials(submission, bad).reason, FailureReason.NO_OPEN_SERVER);
    for (const server of dataStore.getServers()) {
        dataStore.updateServer(server.id, { registrationPaused: false });
    }
    assert.equal(registration.registerWithSubmittedCredentials(submission, bad).reason, FailureReason.IP_LIMIT_REACHED);
    dataStore.deleteUser('alice');
    assert.equal(registration.registerWithSubmittedCredentials(submission, bad).reason, FailureReason.INVALID_INVITE_CODE);
    assert.equal(registration.registerWithSubmittedCredentials(submission, { ...bad, inviteCode: code }).reason,
        FailureReason.WRONG_EMAIL_CODE);

    // 前面几次失败都没有扣邀请码、也没有消耗验证码
    assert.equal(usedCountOf(dataStore, code), 0);
    const created = registration.registerWithSubmittedCredentials(submission, { ...bad, inviteCode: code, emailCode });
    assert.equal(created.outcome, EntryOutcome.REGISTERED);
    assert.equal(created.account.email, 'octo@example.test');
});

test('补交凭证建档：邀请码为空、不存在或已用完时返回邀请码无效，不建档也不扣次数', () => {
    const { registration, dataStore, inviteCodeService } = setup({ env: INVITE_ONLY });
    const code = createInviteCode(inviteCodeService, { maxUses: 1 });
    registration.registerManually({ handle: 'alice', name: 'Alice', inviteCode: code }, OTHER_IP);
    const submission = submissionFor(registration);

    const cases = [
        [{}, '邀请码不能为空'],
        [{ inviteCode: 'NOSUCHCODE' }, '邀请码不存在'],
        [{ inviteCode: code }, '邀请码已用完'],
    ];
    for (const [fields, message] of cases) {
        const result = registration.registerWithSubmittedCredentials(submission, fields);
        assert.equal(result.reason, FailureReason.INVALID_INVITE_CODE);
        assert.equal(result.message, message);
    }
    assert.deepEqual(dataStore.getUsers().map(u => u.handle), ['alice']);
    assert.equal(usedCountOf(dataStore, code), 1);
});

test('补交凭证建档：未开启邀请码时忽略提交的邀请码，不校验也不保存', async () => {
    const { registration, dataStore, emailService } = setup({ env: EMAIL_ONLY });
    const submission = submissionFor(registration);
    await emailService.sendVerificationCode('octo@example.test');

    const result = registration.registerWithSubmittedCredentials(submission, {
        inviteCode: 'ANYTHING', email: 'Octo@Example.test', emailCode: emailService.lastCodeFor('octo@example.test'),
    });

    assert.equal(result.outcome, EntryOutcome.REGISTERED);
    const stored = dataStore.getUserByHandle('octo');
    assert.equal(stored.inviteCode, null);
    assert.equal(stored.email, 'octo@example.test');
});

test('补交凭证建档：注册凭证超长时返回输入不合法', () => {
    const { registration } = setup({ env: INVITE_ONLY });
    const submission = submissionFor(registration);

    const result = registration.registerWithSubmittedCredentials(submission, { inviteCode: 'X'.repeat(33) });

    assert.equal(result.reason, FailureReason.INVALID_INPUT);
    assert.equal(result.message, '邀请码过长（最多 32 个字符）');
});

test('补交凭证建档：第三方身份已在别处建档时直接登录，不再检查注册凭证；账号待选服时重新生成密码', () => {
    const { registration, dataStore, inviteCodeService } = setup({ env: INVITE_ONLY });
    const code = createInviteCode(inviteCodeService, { maxUses: 5 });
    const earlier = submissionFor(registration);
    const later = submissionFor(registration);
    const created = registration.registerWithSubmittedCredentials(later, { inviteCode: code });

    const again = registration.registerWithSubmittedCredentials(earlier, { inviteCode: 'NOSUCHCODE' });

    assert.equal(again.ok, true);
    assert.equal(again.outcome, EntryOutcome.SIGNED_IN);
    assert.equal(again.account.handle, 'octo');
    assert.equal(typeof again.password, 'string');
    assert.notEqual(again.password, created.password);
    assert.ok(verifyPassword(again.password, dataStore.getUserByHandle('octo').password));
    assert.equal(dataStore.getUsers().length, 1);
    assert.equal(usedCountOf(dataStore, code), 1);
});

test('补交凭证建档：用户名在提交时重新生成，停在补交凭证页期间被别人占用就加数字后缀', () => {
    const { registration, inviteCodeService } = setup({ env: INVITE_ONLY });
    const code = createInviteCode(inviteCodeService, { maxUses: 5 });
    const submission = submissionFor(registration);
    registration.registerManually({ handle: 'octo', name: 'Someone', inviteCode: code }, OTHER_IP);

    const result = registration.registerWithSubmittedCredentials(submission, { inviteCode: code });

    assert.equal(result.outcome, EntryOutcome.REGISTERED);
    assert.equal(result.account.handle, 'octo-2');
});

test('补交凭证建档成功输出一条审计日志：时间取自注入的时钟，记下邮箱和邀请码', async () => {
    const { registration, inviteCodeService, emailService, clock } = setup({
        env: { REQUIRE_INVITE_CODE: 'true', REQUIRE_EMAIL_VERIFICATION: 'true' },
    });
    const code = createInviteCode(inviteCodeService);
    const submission = submissionFor(registration);
    clock.advance(60 * 1000);
    await emailService.sendVerificationCode('octo@example.test');

    registration.registerWithSubmittedCredentials(submission, {
        inviteCode: code, email: 'octo@example.test', emailCode: emailService.lastCodeFor('octo@example.test'),
    });

    assert.deepEqual(auditLines, [
        `[OAuth注册审计] 时间 2026-01-01T00:01:00.000Z，IP ${IP}，提供商 github，用户名 octo，邮箱 octo@example.test，邀请码 ${code}`,
    ]);
});
