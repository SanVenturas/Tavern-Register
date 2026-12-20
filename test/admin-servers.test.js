import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, loginAsAdmin, seedLegacyUsers, startTestApp } from './helpers/harness.js';

let app;

beforeEach(async () => {
    app = await startTestApp();
});

afterEach(async () => {
    await app.close();
});

test('修改服务器的本体数据目录和存储限额后保存成功，再次读取是新值', async () => {
    const server = await addServer(app);
    const admin = await loginAsAdmin(app);

    const update = await admin.put(`/api/admin/servers/${server.id}`, {
        localDataRoot: '/srv/sillytavern/data',
        storageLimitValue: 2,
        storageLimitUnit: 'gb',
        storageCheckIntervalMinutes: 10,
    });

    assert.equal(update.status, 200, update.text);
    assert.equal(update.data.success, true);

    const reread = await admin.get(`/api/admin/servers/${server.id}`);
    assert.equal(reread.status, 200);
    assert.equal(reread.data.server.localDataRoot, '/srv/sillytavern/data');
    assert.equal(reread.data.server.storageLimitValue, 2);
    assert.equal(reread.data.server.storageLimitUnit, 'gb');
    assert.equal(reread.data.server.storageLimitBytes, 2 * 1024 ** 3);
    assert.equal(reread.data.server.storageCheckIntervalMinutes, 10);
});

test('删除用户后再注册，用户 id 不重复', async () => {
    const server = await addServer(app);
    const admin = await loginAsAdmin(app);
    for (const handle of ['alice', 'bob']) {
        const res = await app.newSession().post('/register', { handle, name: handle, password: 'pw-123456' });
        assert.equal(res.status, 201);
    }

    const removed = await admin.post('/api/admin/users/delete-remote', { handle: 'alice', serverId: server.id });
    assert.equal(removed.status, 200, removed.text);
    const carol = await app.newSession().post('/register', { handle: 'carol', name: 'carol', password: 'pw-123456' });
    assert.equal(carol.status, 201);

    const list = await admin.get('/api/admin/users');
    const ids = list.data.users.map(u => u.id);
    assert.deepEqual(list.data.users.map(u => u.handle).sort(), ['bob', 'carol']);
    assert.equal(new Set(ids).size, ids.length, `重复的 id: ${ids.join(', ')}`);
});

test('旧数据里用户的服务器 ID 是字符串时，用户列表照样显示服务器名称', async () => {
    const server = await addServer(app, { name: '老服务器' });
    seedLegacyUsers(app, [{ handle: 'legacy', registrationMethod: 'manual', serverId: String(server.id) }]);
    const admin = await loginAsAdmin(app);

    const list = await admin.get('/api/admin/users');

    assert.equal(list.status, 200);
    assert.equal(list.data.users.find(u => u.handle === 'legacy').serverName, '老服务器');
});
