import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRegistration, FailureReason } from '../src/registration.js';
import { DataStore } from '../src/dataStore.js';
import { InviteCodeService } from '../src/inviteCodeService.js';
import { loadConfig } from '../src/config.js';
import { verifyPassword } from '../src/passwords.js';
import { createFakeClock, createFakeEmailService, createFakeSillyTavern } from './helpers/fakes.js';

const IP = '203.0.113.5';
const OTHER_IP = '203.0.113.6';

let dataDir;
let auditLines;

beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-registration-'));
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
    const sillyTavern = createFakeSillyTavern();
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
        createSillyTavernClient: sillyTavern.factory,
        clock,
        config,
    });
    return { registration, dataStore, inviteCodeService, emailService, clock, config };
}

test('手动建档：账号处于待选服，返回要暂存的明文密码，本地只保存哈希', () => {
    const { registration, dataStore } = setup();

    const result = registration.registerManually({ handle: 'alice', name: 'Alice', password: 'alice-password' }, IP);

    assert.equal(result.ok, true);
    assert.equal(result.account.handle, 'alice');
    assert.equal(result.password, 'alice-password');
    assert.equal(result.passwordGenerated, false);
    const stored = dataStore.getUserByHandle('alice');
    assert.equal(stored.registrationStatus, 'pending_selection');
    assert.equal(stored.name, 'Alice');
    assert.equal(stored.registrationMethod, 'manual');
    assert.equal(stored.ip, IP);
    assert.notEqual(stored.password, 'alice-password');
    assert.ok(verifyPassword('alice-password', stored.password));
});

test('没填密码时生成随机密码并返回，每次都不同；本地只保存它的哈希', () => {
    const { registration, dataStore } = setup();

    const first = registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);
    const second = registration.registerManually({ handle: 'bob', name: 'Bob', password: '   ' }, OTHER_IP);

    for (const result of [first, second]) {
        assert.equal(result.ok, true);
        assert.equal(result.passwordGenerated, true);
        assert.equal(typeof result.password, 'string');
        assert.ok(result.password.length >= 12);
        assert.notEqual(result.password, '123456');
    }
    assert.notEqual(first.password, second.password);
    assert.ok(verifyPassword(first.password, dataStore.getUserByHandle('alice').password));
    assert.ok(verifyPassword(second.password, dataStore.getUserByHandle('bob').password));
});

test('输入整理：去掉首尾空格，用户名规范化', () => {
    const { registration, dataStore } = setup();

    const result = registration.registerManually(
        { handle: '  Alice Smith ', name: '  Alice  ', password: '  alice-password  ' },
        IP,
    );

    assert.equal(result.ok, true);
    assert.equal(result.account.handle, 'alice-smith');
    assert.equal(result.password, 'alice-password');
    const stored = dataStore.getUserByHandle('alice-smith');
    assert.equal(stored.name, 'Alice');
    assert.ok(verifyPassword('alice-password', stored.password));
});

test('用户名或显示名为空（或不是字符串）时返回输入不合法，不建档', () => {
    const { registration, dataStore } = setup();

    const cases = [
        [{ handle: '   ', name: 'Alice' }, '用户标识不能为空'],
        [{ name: 'Alice' }, '用户标识不能为空'],
        [{ handle: 'alice', name: '' }, '显示名称不能为空'],
        [{ handle: 'alice', name: 42 }, '显示名称不能为空'],
    ];
    for (const [fields, message] of cases) {
        const result = registration.registerManually(fields, IP);
        assert.equal(result.ok, false);
        assert.equal(result.reason, FailureReason.INVALID_INPUT);
        assert.equal(result.message, message);
    }
    assert.deepEqual(dataStore.getUsers(), []);
});

test('超过长度上限的输入返回输入不合法：用户名 64、显示名 64、密码 128、邀请码 32、邮箱 256、验证码 10', () => {
    const { registration, dataStore } = setup({
        env: { REQUIRE_INVITE_CODE: 'true', REQUIRE_EMAIL_VERIFICATION: 'true' },
    });
    const valid = {
        handle: 'alice', name: 'Alice', password: 'pw', inviteCode: 'CODE', email: 'a@example.test', emailCode: '123456',
    };
    const limits = { handle: 64, name: 64, password: 128, inviteCode: 32, email: 256, emailCode: 10 };

    for (const [field, limit] of Object.entries(limits)) {
        const result = registration.registerManually({ ...valid, [field]: 'x'.repeat(limit + 1) }, IP);
        assert.equal(result.ok, false, field);
        assert.equal(result.reason, FailureReason.INVALID_INPUT, field);
    }
    assert.deepEqual(dataStore.getUsers(), []);
});

test('长度正好在上限的用户名和显示名可以建档', () => {
    const { registration } = setup();

    const result = registration.registerManually({ handle: 'a'.repeat(64), name: 'A'.repeat(64) }, IP);

    assert.equal(result.ok, true);
    assert.equal(result.account.handle, 'a'.repeat(64));
});

test('没有开放注册的服务器时返回没有开放的服务器：没有服务器、全部暂停注册、全部停用都算', () => {
    const scenarios = [
        [],
        [{ registrationPaused: true }],
        [{ isActive: false }],
    ];
    for (const servers of scenarios) {
        const { registration, dataStore } = setup({ servers: [] });
        for (const server of servers) {
            const { id } = dataStore.addServer({ name: 's', url: 'http://st.test', admin_username: 'a', admin_password: 'b' });
            dataStore.updateServer(id, server);
        }

        const result = registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);

        assert.equal(result.ok, false);
        assert.equal(result.reason, FailureReason.NO_OPEN_SERVER);
        assert.equal(result.message, '暂无可用服务器，请稍后再试');
        assert.deepEqual(dataStore.getUsers(), []);
        fs.rmSync(dataDir, { recursive: true, force: true });
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-registration-'));
    }
});

test('开启 IP 限制时，同一 IP 第二次建档返回 IP 名额已用完（待选服的账号也占名额）', () => {
    const { registration, dataStore } = setup({ env: { ENABLE_IP_LIMIT: 'true' } });
    assert.equal(registration.registerManually({ handle: 'alice', name: 'Alice' }, IP).ok, true);

    const again = registration.registerManually({ handle: 'bob', name: 'Bob' }, IP);
    const otherIp = registration.registerManually({ handle: 'carol', name: 'Carol' }, OTHER_IP);

    assert.equal(again.ok, false);
    assert.equal(again.reason, FailureReason.IP_LIMIT_REACHED);
    assert.equal(again.message, '您的 IP 地址已注册过账号，每个 IP 只能注册一次');
    assert.ok(!dataStore.getUserByHandle('bob'));
    assert.equal(otherIp.ok, true);
});

test('未开启 IP 限制时，同一 IP 可以多次建档', () => {
    const { registration } = setup();
    registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);

    assert.equal(registration.registerManually({ handle: 'bob', name: 'Bob' }, IP).ok, true);
});

test('用户名已被占用时返回用户名已占用，带上原账号的注册方式和注册时间', () => {
    const { registration, clock } = setup();
    registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);
    clock.advance(60_000);

    const result = registration.registerManually({ handle: ' ALICE ', name: 'Another Alice' }, OTHER_IP);

    assert.equal(result.ok, false);
    assert.equal(result.reason, FailureReason.HANDLE_TAKEN);
    assert.deepEqual(result.existingAccount, {
        registrationMethod: 'manual',
        registeredAt: '2026-01-01T00:00:00.000Z',
    });
    const registeredAtText = new Date('2026-01-01T00:00:00.000Z').toLocaleString('zh-CN');
    assert.equal(result.message, `该用户名已被注册（注册方式：手动注册，注册时间：${registeredAtText}）`);
});

test('用户名被第三方登录账号或其他来源的账号占用时，提示里写明对应的注册方式', () => {
    const { registration, dataStore } = setup();
    dataStore.recordUser({ handle: 'octo', name: 'Octo', registrationMethod: 'oauth:github', oauthProvider: 'github', oauthId: '1' });
    dataStore.recordUser({ handle: 'synced', name: 'Synced', registrationMethod: 'synced' });

    const oauth = registration.registerManually({ handle: 'octo', name: 'Octo' }, IP);
    const other = registration.registerManually({ handle: 'synced', name: 'Synced' }, IP);

    assert.equal(oauth.reason, FailureReason.HANDLE_TAKEN);
    assert.match(oauth.message, /注册方式：GITHUB 一键注册/);
    assert.equal(other.reason, FailureReason.HANDLE_TAKEN);
    assert.match(other.message, /注册方式：其他方式/);
});

test('闸门顺序：同时触发多道时报最靠前的那一道（服务器 → IP 名额 → 用户名）', () => {
    const { registration, dataStore } = setup({ env: { ENABLE_IP_LIMIT: 'true' } });
    registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);

    const ipAndHandle = registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);
    assert.equal(ipAndHandle.reason, FailureReason.IP_LIMIT_REACHED);

    for (const server of dataStore.getServers()) {
        dataStore.updateServer(server.id, { registrationPaused: true });
    }
    const all = registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);
    assert.equal(all.reason, FailureReason.NO_OPEN_SERVER);
});

/** 生成一个邀请码，返回码本身 */
function createInviteCode(inviteCodeService, options = {}) {
    const [{ code }] = inviteCodeService.createInviteCodes({ count: 1, maxUses: 1, ...options });
    return code;
}

function usedCountOf(dataStore, code) {
    return dataStore.getInviteCodes().find(c => c.code === code).usedCount;
}

const INVITE_ONLY = { REQUIRE_INVITE_CODE: 'true' };
const EMAIL_ONLY = { REQUIRE_EMAIL_VERIFICATION: 'true' };
const INVITE_AND_EMAIL = { ...INVITE_ONLY, ...EMAIL_ONLY };

test('用有效邀请码建档：邀请码转大写后保存在账号上，已用次数加 1', () => {
    const { registration, dataStore, inviteCodeService } = setup({ env: INVITE_ONLY });
    const code = createInviteCode(inviteCodeService, { maxUses: 2 });

    const result = registration.registerManually({ handle: 'alice', name: 'Alice', inviteCode: ` ${code.toLowerCase()} ` }, IP);

    assert.equal(result.ok, true, result.message);
    assert.equal(dataStore.getUserByHandle('alice').inviteCode, code);
    assert.equal(usedCountOf(dataStore, code), 1);
});

test('邀请码为空、不存在、已停用、已过期时返回邀请码无效，不扣次数也不建档', () => {
    const { registration, dataStore, inviteCodeService, clock } = setup({ env: INVITE_ONLY });
    const DAY = 24 * 60 * 60 * 1000;
    const expiring = createInviteCode(inviteCodeService, { expiresAt: new Date(clock.now() + DAY).toISOString() });
    const disabled = createInviteCode(inviteCodeService);
    dataStore.toggleInviteCode(disabled, false);
    clock.advance(2 * DAY);

    const cases = [
        ['', '邀请码不能为空'],
        ['NOSUCHCODE', '邀请码不存在'],
        [disabled, '邀请码已停用'],
        [expiring, '邀请码已过期'],
    ];
    for (const [inviteCode, message] of cases) {
        const result = registration.registerManually({ handle: 'alice', name: 'Alice', inviteCode }, IP);
        assert.equal(result.ok, false);
        assert.equal(result.reason, FailureReason.INVALID_INVITE_CODE);
        assert.equal(result.message, message);
    }
    assert.deepEqual(dataStore.getUsers(), []);
    assert.equal(usedCountOf(dataStore, expiring), 0);
    assert.equal(usedCountOf(dataStore, disabled), 0);
});

test('未开启邀请码时忽略提交的邀请码，不校验也不保存', () => {
    const { registration, dataStore } = setup();

    const result = registration.registerManually(
        { handle: 'alice', name: 'Alice', inviteCode: '<img src=x onerror=alert(1)>'.repeat(5) },
        IP,
    );

    assert.equal(result.ok, true, result.message);
    assert.equal(dataStore.getUserByHandle('alice').inviteCode ?? null, null);
});

test('邮箱验证码正确时建档：邮箱转小写后保存，验证码被消耗', async () => {
    const { registration, dataStore, emailService } = setup({ env: EMAIL_ONLY });
    await emailService.sendVerificationCode('alice@example.test');
    const emailCode = emailService.lastCodeFor('alice@example.test');

    const first = registration.registerManually(
        { handle: 'alice', name: 'Alice', email: ' Alice@Example.TEST ', emailCode },
        IP,
    );
    const reused = registration.registerManually(
        { handle: 'alice2', name: 'Alice', email: 'other@example.test', emailCode },
        IP,
    );

    assert.equal(first.ok, true, first.message);
    assert.equal(dataStore.getUserByHandle('alice').email, 'alice@example.test');
    assert.equal(reused.reason, FailureReason.WRONG_EMAIL_CODE);
});

test('邮箱为空或格式不对时返回邮箱不合法；邮箱已被使用时返回邮箱已被使用', async () => {
    const { registration, emailService } = setup({ env: EMAIL_ONLY });
    await emailService.sendVerificationCode('alice@example.test');
    registration.registerManually(
        { handle: 'alice', name: 'Alice', email: 'alice@example.test', emailCode: emailService.lastCodeFor('alice@example.test') },
        IP,
    );

    const empty = registration.registerManually({ handle: 'bob', name: 'Bob', email: ' ', emailCode: '1' }, IP);
    const malformed = registration.registerManually({ handle: 'bob', name: 'Bob', email: 'not-an-email', emailCode: '1' }, IP);
    const taken = registration.registerManually({ handle: 'bob', name: 'Bob', email: 'ALICE@example.test', emailCode: '1' }, IP);

    assert.equal(empty.reason, FailureReason.INVALID_EMAIL);
    assert.equal(empty.message, '邮箱地址不能为空');
    assert.equal(malformed.reason, FailureReason.INVALID_EMAIL);
    assert.equal(malformed.message, '邮箱格式不正确');
    assert.equal(taken.reason, FailureReason.EMAIL_TAKEN);
    assert.equal(taken.message, '该邮箱已被注册，请使用其他邮箱或直接登录');
});

test('验证码为空或错误时返回验证码错误，不建档', async () => {
    const { registration, dataStore, emailService } = setup({ env: EMAIL_ONLY });
    await emailService.sendVerificationCode('alice@example.test');

    const empty = registration.registerManually({ handle: 'alice', name: 'Alice', email: 'alice@example.test' }, IP);
    const wrong = registration.registerManually(
        { handle: 'alice', name: 'Alice', email: 'alice@example.test', emailCode: '000000' },
        IP,
    );

    assert.equal(empty.reason, FailureReason.WRONG_EMAIL_CODE);
    assert.equal(empty.message, '邮箱验证码不能为空');
    assert.equal(wrong.reason, FailureReason.WRONG_EMAIL_CODE);
    assert.equal(wrong.message, '验证码错误');
    assert.deepEqual(dataStore.getUsers(), []);
});

test('未开启邮箱验证时忽略提交的邮箱和验证码，不校验也不保存', () => {
    const { registration, dataStore } = setup();

    const result = registration.registerManually(
        { handle: 'alice', name: 'Alice', email: 'x'.repeat(300), emailCode: 'not-a-code-at-all' },
        IP,
    );

    assert.equal(result.ok, true, result.message);
    assert.equal(dataStore.getUserByHandle('alice').email ?? null, null);
});

test('闸门顺序：邀请码无效时先报邀请码，邮箱验证码不被消耗', async () => {
    const { registration, emailService, inviteCodeService } = setup({ env: INVITE_AND_EMAIL });
    await emailService.sendVerificationCode('alice@example.test');
    const emailCode = emailService.lastCodeFor('alice@example.test');
    const fields = { handle: 'alice', name: 'Alice', email: 'alice@example.test', emailCode };

    const invalid = registration.registerManually({ ...fields, inviteCode: 'NOSUCHCODE' }, IP);
    const retry = registration.registerManually({ ...fields, inviteCode: createInviteCode(inviteCodeService) }, IP);

    assert.equal(invalid.reason, FailureReason.INVALID_INVITE_CODE);
    assert.equal(retry.ok, true, retry.message);
});

test('闸门顺序：服务器、IP 名额、用户名任一道没过时，邀请码和邮箱验证码都不被消耗', async () => {
    const { registration, dataStore, emailService, inviteCodeService } = setup({
        env: { ...INVITE_AND_EMAIL, ENABLE_IP_LIMIT: 'true' },
    });
    dataStore.recordUser({ handle: 'taken', name: 'Taken', registrationMethod: 'manual', ip: OTHER_IP });
    await emailService.sendVerificationCode('alice@example.test');
    const code = createInviteCode(inviteCodeService);
    const fields = {
        name: 'Alice', inviteCode: code, email: 'alice@example.test', emailCode: emailService.lastCodeFor('alice@example.test'),
    };

    const handleTaken = registration.registerManually({ ...fields, handle: 'taken' }, IP);
    const ipLimit = registration.registerManually({ ...fields, handle: 'alice' }, OTHER_IP);
    const [server] = dataStore.getServers();
    dataStore.updateServer(server.id, { registrationPaused: true });
    const noServer = registration.registerManually({ ...fields, handle: 'alice' }, IP);
    dataStore.updateServer(server.id, { registrationPaused: false });
    const retry = registration.registerManually({ ...fields, handle: 'alice' }, IP);

    assert.equal(handleTaken.reason, FailureReason.HANDLE_TAKEN);
    assert.equal(ipLimit.reason, FailureReason.IP_LIMIT_REACHED);
    assert.equal(noServer.reason, FailureReason.NO_OPEN_SERVER);
    assert.equal(retry.ok, true, retry.message);
    assert.equal(usedCountOf(dataStore, code), 1);
});

test('邮箱验证码错误导致建档失败时，邀请码不扣次数', async () => {
    const { registration, dataStore, emailService, inviteCodeService } = setup({ env: INVITE_AND_EMAIL });
    await emailService.sendVerificationCode('alice@example.test');
    const code = createInviteCode(inviteCodeService);

    const result = registration.registerManually(
        { handle: 'alice', name: 'Alice', inviteCode: code, email: 'alice@example.test', emailCode: '000000' },
        IP,
    );

    assert.equal(result.reason, FailureReason.WRONG_EMAIL_CODE);
    assert.equal(usedCountOf(dataStore, code), 0);
});

test('邀请码在校验通过后、扣减之前被别的请求用完时，返回邀请码扣减失败并撤销刚建的档', () => {
    const { registration, dataStore, inviteCodeService } = setup({ env: INVITE_ONLY });
    const code = createInviteCode(inviteCodeService, { maxUses: 1 });
    // 模拟并发：另一个请求恰好在这次校验之后、扣减之前用掉了最后一次
    const racingInviteCodes = {
        validate(c) {
            const check = inviteCodeService.validate(c);
            inviteCodeService.consume(c, 'someone-else');
            return check;
        },
        consume: (c, usedBy) => inviteCodeService.consume(c, usedBy),
    };
    const racing = createRegistration({
        dataStore,
        inviteCodeService: racingInviteCodes,
        emailService: createFakeEmailService(),
        createSillyTavernClient: createFakeSillyTavern().factory,
        clock: createFakeClock(),
        config: loadConfig({
            ADMIN_PANEL_PASSWORD: 'test-admin-password', SESSION_SECRET: 's', DATA_DIR: dataDir, ...INVITE_ONLY,
        }),
    });

    const result = racing.registerManually({ handle: 'alice', name: 'Alice', inviteCode: code }, IP);

    assert.equal(result.ok, false);
    assert.equal(result.reason, FailureReason.INVITE_CODE_CONSUME_FAILED);
    assert.equal(result.message, '邀请码已用完');
    assert.deepEqual(dataStore.getUsers(), []);
    assert.equal(usedCountOf(dataStore, code), 1);
    assert.equal(registration.registerManually({ handle: 'bob', name: 'Bob', inviteCode: code }, IP).reason,
        FailureReason.INVALID_INVITE_CODE);
});

test('建档成功输出一条审计日志：时间取自注入的时钟，记下 IP、用户名、邮箱', async () => {
    const { registration, emailService, clock } = setup({ env: EMAIL_ONLY });
    clock.advance(90 * 60 * 1000);
    await emailService.sendVerificationCode('alice@example.test');

    registration.registerManually({
        handle: 'alice', name: 'Alice', email: 'alice@example.test', emailCode: emailService.lastCodeFor('alice@example.test'),
    }, IP);

    assert.deepEqual(auditLines, [
        `[注册审计] 时间 2026-01-01T01:30:00.000Z，IP ${IP}，用户名 alice，邮箱 alice@example.test，本地创建成功，等待选服`,
    ]);
});

test('建档失败时不输出审计日志', () => {
    const { registration } = setup({ servers: [] });

    registration.registerManually({ handle: 'alice', name: 'Alice' }, IP);

    assert.deepEqual(auditLines, []);
});
