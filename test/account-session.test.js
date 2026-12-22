import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createAccountSession } from '../src/accountSession.js';

// 会话 module 只包住一个 session 对象：这里用普通对象代替 express-session 的 req.session

test('新会话没有当前账号；切换后读到的就是切换到的账号', () => {
    const session = createAccountSession({});
    assert.equal(session.currentAccount(), null);

    session.switchAccount('alice');
    assert.equal(session.currentAccount(), 'alice');

    session.switchAccount('bob');
    assert.equal(session.currentAccount(), 'bob');
});

test('暂存的密码只属于暂存时指定的账号：切换账号后取不到上一个账号的密码', () => {
    const session = createAccountSession({});
    session.switchAccount('alice');
    session.stashPassword('alice', 'alice-secret');
    assert.equal(session.stashedPassword(), 'alice-secret');

    session.switchAccount('bob');
    assert.equal(session.stashedPassword(), null);
});

test('标记为在选服页展示一次的密码，只有第一次能取到，之后仍可用于选服', () => {
    const session = createAccountSession({});
    session.switchAccount('alice');
    session.stashPassword('alice', 'generated-secret', { showOnSelectServer: true });

    assert.equal(session.takePasswordToShow(), 'generated-secret');
    assert.equal(session.takePasswordToShow(), undefined);
    assert.equal(session.stashedPassword(), 'generated-secret');
});

test('没有标记展示的暂存密码不会被展示', () => {
    const session = createAccountSession({});
    session.switchAccount('alice');
    session.stashPassword('alice', 'typed-by-user');

    assert.equal(session.takePasswordToShow(), undefined);
});

test('一次性展示的密码也只对所属账号生效', () => {
    const session = createAccountSession({});
    session.switchAccount('alice');
    session.stashPassword('alice', 'generated-secret', { showOnSelectServer: true });

    session.switchAccount('bob');
    assert.equal(session.takePasswordToShow(), undefined);
});

test('清除暂存密码后，当前账号取不到密码，也不会再展示', () => {
    const session = createAccountSession({});
    session.switchAccount('alice');
    session.stashPassword('alice', 'generated-secret', { showOnSelectServer: true });

    session.clearStashedPassword('alice');

    assert.equal(session.stashedPassword(), null);
    assert.equal(session.takePasswordToShow(), undefined);
    assert.equal(session.currentAccount(), 'alice');
});

test('第三方登录握手：state 对得上时返回提供商和回调地址，并且只能消费一次', () => {
    const session = createAccountSession({});
    session.startOAuthHandshake({ state: 'state-1', provider: 'github', baseUrl: 'https://register.example' });

    assert.deepEqual(session.consumeOAuthHandshake('state-1'), {
        provider: 'github',
        baseUrl: 'https://register.example',
    });
    assert.equal(session.consumeOAuthHandshake('state-1'), null);
});

test('第三方登录握手：state 对不上或没有开始过握手时校验失败，握手同时作废', () => {
    assert.equal(createAccountSession({}).consumeOAuthHandshake('anything'), null);

    const session = createAccountSession({});
    session.startOAuthHandshake({ state: 'state-1', provider: 'github', baseUrl: 'https://register.example' });
    assert.equal(session.consumeOAuthHandshake('forged'), null);
    assert.equal(session.consumeOAuthHandshake('state-1'), null);
});

test('第三方登录握手：没有收到 state 时校验失败', () => {
    const session = createAccountSession({});
    session.startOAuthHandshake({ state: 'state-1', provider: 'github', baseUrl: 'https://register.example' });
    assert.equal(session.consumeOAuthHandshake(undefined), null);
});

const SUBMISSION = {
    username: 'octocat',
    displayName: 'The Octocat',
    provider: 'github',
    oauthId: '1001',
    ip: '203.0.113.5',
};

test('补交凭证数据：暂存后可以取出，取出不会清掉它（用户可以改了凭证再提交）', () => {
    const session = createAccountSession({});
    assert.equal(session.credentialsSubmission(), null);

    session.stashCredentialsSubmission(SUBMISSION);
    assert.deepEqual(session.credentialsSubmission(), SUBMISSION);
    assert.deepEqual(session.credentialsSubmission(), SUBMISSION);
});

test('升级前暂存的补交凭证数据没有提供商用户 ID，视为已失效', () => {
    const { oauthId: _dropped, ...legacy } = SUBMISSION;
    const raw = {};
    const session = createAccountSession(raw);
    session.stashCredentialsSubmission(legacy);

    assert.equal(session.credentialsSubmission(), null);
    // 失效的数据被丢掉：换一个包住同一 session 的实例也取不到
    assert.equal(createAccountSession(raw).credentialsSubmission(), null);
});

test('清理第三方登录的全部临时状态：握手和补交凭证数据都作废，当前账号和暂存密码不受影响', () => {
    const session = createAccountSession({});
    session.switchAccount('alice');
    session.stashPassword('alice', 'alice-secret');
    session.startOAuthHandshake({ state: 'state-1', provider: 'github', baseUrl: 'https://register.example' });
    session.stashCredentialsSubmission(SUBMISSION);

    session.clearOAuthState();

    assert.equal(session.consumeOAuthHandshake('state-1'), null);
    assert.equal(session.credentialsSubmission(), null);
    assert.equal(session.currentAccount(), 'alice');
    assert.equal(session.stashedPassword(), 'alice-secret');
});

test('同一个 session 对象换一个会话 module 实例来包，读到的状态一样（每个请求各包一次）', () => {
    const raw = {};
    const first = createAccountSession(raw);
    first.switchAccount('alice');
    first.stashPassword('alice', 'generated-secret', { showOnSelectServer: true });
    first.stashCredentialsSubmission(SUBMISSION);

    const second = createAccountSession(raw);
    assert.equal(second.currentAccount(), 'alice');
    assert.equal(second.takePasswordToShow(), 'generated-secret');
    assert.equal(createAccountSession(raw).takePasswordToShow(), undefined);
    assert.deepEqual(second.credentialsSubmission(), SUBMISSION);
});
