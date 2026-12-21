import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { loginAsAdmin, startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = null;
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
