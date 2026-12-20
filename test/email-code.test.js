import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

const HOUR = 60 * 60 * 1000;

test('未开启邮箱验证时，发送验证码接口返回 404，且不发出任何邮件', async () => {
    app = await startTestApp();

    const res = await app.newSession().post('/api/email/send-code', { email: 'alice@example.com' });

    assert.equal(res.status, 404);
    assert.equal(app.email.sent.length, 0);
});

const EMAIL_ENV = { REQUIRE_EMAIL_VERIFICATION: 'true' };

async function sendCode(session, email) {
    return session.post('/api/email/send-code', { email });
}

test('同一 IP 每小时向不同邮箱发送超过上限时返回 429，并提示需要等待的时间', async () => {
    app = await startTestApp({ env: { ...EMAIL_ENV, EMAIL_CODE_IP_HOURLY_LIMIT: '3' } });
    const visitor = app.newSession({ clientAddress: '127.0.0.2' });

    for (let i = 1; i <= 3; i++) {
        const res = await sendCode(visitor, `user${i}@example.com`);
        assert.equal(res.status, 200);
    }
    app.clock.advance(20 * 60 * 1000);

    const blocked = await sendCode(visitor, 'user4@example.com');

    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.success, false);
    assert.match(blocked.data.message, /40 分钟/);
    assert.equal(app.email.sent.length, 3);

    const otherVisitor = app.newSession({ clientAddress: '127.0.0.3' });
    assert.equal((await sendCode(otherVisitor, 'user5@example.com')).status, 200);
});

test('全站每小时总量达到上限后，任何 IP 都返回 429', async () => {
    app = await startTestApp({
        env: { ...EMAIL_ENV, EMAIL_CODE_IP_HOURLY_LIMIT: '10', EMAIL_CODE_GLOBAL_HOURLY_LIMIT: '3' },
    });

    for (let i = 1; i <= 3; i++) {
        const visitor = app.newSession({ clientAddress: `127.0.0.${i + 1}` });
        assert.equal((await sendCode(visitor, `user${i}@example.com`)).status, 200);
    }

    const fresh = app.newSession({ clientAddress: '127.0.0.9' });
    const blocked = await sendCode(fresh, 'user4@example.com');

    assert.equal(blocked.status, 429);
    assert.match(blocked.data.message, /60 分钟/);
    assert.equal(app.email.sent.length, 3);
});

test('用假时钟推进一小时后，每 IP 和全站的限额都恢复', async () => {
    app = await startTestApp({
        env: { ...EMAIL_ENV, EMAIL_CODE_IP_HOURLY_LIMIT: '2', EMAIL_CODE_GLOBAL_HOURLY_LIMIT: '3' },
    });
    const visitor = app.newSession({ clientAddress: '127.0.0.2' });
    const other = app.newSession({ clientAddress: '127.0.0.3' });

    assert.equal((await sendCode(visitor, 'a1@example.com')).status, 200);
    assert.equal((await sendCode(visitor, 'a2@example.com')).status, 200);
    assert.equal((await sendCode(other, 'b1@example.com')).status, 200);
    assert.equal((await sendCode(visitor, 'a3@example.com')).status, 429);
    assert.equal((await sendCode(other, 'b2@example.com')).status, 429);

    app.clock.advance(HOUR);

    assert.equal((await sendCode(visitor, 'a3@example.com')).status, 200);
    assert.equal((await sendCode(other, 'b2@example.com')).status, 200);
});
