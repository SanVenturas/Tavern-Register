import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { ADMIN_PASSWORD, addServer, startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

const MINUTE = 60 * 1000;

/** 手动注册一个可以用密码登录的用户。 */
async function registerUser(testApp, handle, password) {
    const res = await testApp.newSession().post('/register', { handle, name: handle, password });
    assert.equal(res.status, 201, `注册 ${handle} 失败: ${res.text}`);
}

test('同一 IP 对用户登录连续失败达到上限后返回 429，提示里有剩余等待时间', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: '3', LOGIN_LOCKOUT_TIME: '15' } });
    await addServer(app);
    await registerUser(app, 'alice', 'alice-password');
    const attacker = app.newSession();

    for (let i = 0; i < 3; i++) {
        const res = await attacker.post('/api/login', { handle: 'alice', password: 'wrong' });
        assert.equal(res.status, 401);
    }

    const locked = await attacker.post('/api/login', { handle: 'alice', password: 'alice-password' });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.success, false);
    assert.match(locked.data.message, /15 分钟/);
});

test('换不同 IP 对同一用户名连续失败达到上限后，该用户名同样被锁定', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: '3' } });
    await addServer(app);
    await registerUser(app, 'alice', 'alice-password');

    for (let i = 2; i <= 4; i++) {
        const res = await app.newSession({ clientAddress: `127.0.0.${i}` })
            .post('/api/login', { handle: 'alice', password: 'wrong' });
        assert.equal(res.status, 401);
    }

    const fromFreshIp = await app.newSession({ clientAddress: '127.0.0.9' })
        .post('/api/login', { handle: 'Alice', password: 'alice-password' });
    assert.equal(fromFreshIp.status, 429);
    assert.match(fromFreshIp.data.message, /分钟/);
});

test('锁定时间过后可以再次尝试', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: '3', LOGIN_LOCKOUT_TIME: '10' } });
    await addServer(app);
    await registerUser(app, 'alice', 'alice-password');
    const user = app.newSession();

    for (let i = 0; i < 3; i++) {
        await user.post('/api/login', { handle: 'alice', password: 'wrong' });
    }
    assert.equal((await user.post('/api/login', { handle: 'alice', password: 'alice-password' })).status, 429);

    app.clock.advance(9 * MINUTE);
    const stillLocked = await user.post('/api/login', { handle: 'alice', password: 'alice-password' });
    assert.equal(stillLocked.status, 429);
    assert.match(stillLocked.data.message, /1 分钟/);

    app.clock.advance(1 * MINUTE);
    const afterLockout = await user.post('/api/login', { handle: 'alice', password: 'alice-password' });
    assert.equal(afterLockout.status, 200);
    assert.equal(afterLockout.data.success, true);
});

test('登录成功后清除该 IP 和该用户名的失败计数', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: '3' } });
    await addServer(app);
    await registerUser(app, 'alice', 'alice-password');
    const user = app.newSession();

    for (let i = 0; i < 2; i++) {
        assert.equal((await user.post('/api/login', { handle: 'alice', password: 'wrong' })).status, 401);
    }
    assert.equal((await user.post('/api/login', { handle: 'alice', password: 'alice-password' })).status, 200);

    // 如果计数没清，再失败一次就会达到上限；清掉之后还能再失败两次而不被锁定
    for (let i = 0; i < 2; i++) {
        const res = await app.newSession().post('/api/login', { handle: 'alice', password: 'wrong' });
        assert.equal(res.status, 401);
    }
    const res = await app.newSession().post('/api/login', { handle: 'alice', password: 'alice-password' });
    assert.equal(res.status, 200);
});

test('最大尝试次数和锁定时长配置成非数字时，使用默认值（5 次、15 分钟），锁定照常生效', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: 'abc', LOGIN_LOCKOUT_TIME: 'fifteen' } });
    await addServer(app);
    await registerUser(app, 'alice', 'alice-password');
    const user = app.newSession();

    for (let i = 0; i < 5; i++) {
        assert.equal((await user.post('/api/login', { handle: 'alice', password: 'wrong' })).status, 401);
    }
    const locked = await user.post('/api/login', { handle: 'alice', password: 'alice-password' });
    assert.equal(locked.status, 429);
    assert.match(locked.data.message, /15 分钟/);

    app.clock.advance(15 * MINUTE);
    assert.equal((await user.post('/api/login', { handle: 'alice', password: 'alice-password' })).status, 200);
});

test('管理员登录在配置非数字时同样使用默认值，锁定照常生效', async () => {
    app = await startTestApp({ env: { MAX_LOGIN_ATTEMPTS: 'abc', LOGIN_LOCKOUT_TIME: 'fifteen' } });
    const attacker = app.newSession();

    for (let i = 0; i < 5; i++) {
        assert.equal((await attacker.post('/api/admin/login', { password: 'wrong' })).status, 401);
    }
    const locked = await attacker.post('/api/admin/login', { password: ADMIN_PASSWORD });
    assert.equal(locked.status, 429);
    assert.match(locked.data.message, /15 分钟/);
});
