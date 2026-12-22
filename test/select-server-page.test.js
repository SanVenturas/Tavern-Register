import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, loginAsAdmin, startTestApp } from './helpers/harness.js';
import { assertUserPage } from './helpers/pageAssets.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

/** 启动有一台服务器的应用，建档一个待选服的账号，返回它的会话和服务器 */
async function registerAlice() {
    app = await startTestApp();
    const server = await addServer(app);
    const alice = app.newSession();
    const res = await alice.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    assert.equal(res.status, 201, res.text);
    return { alice, server };
}

async function assertSelectServerPage(session) {
    const { html, local } = await assertUserPage(session, '/select-server');
    assert.ok(local.some(file => file.endsWith('.js')), '选服页应引用本站脚本');
    assert.ok(!html.includes('绑定'), '选服页应写“选择服务器”，不写“绑定”');
}

test('待选服的账号打开选服页返回 HTML，引用的样式和脚本都能取到，不引用外站文件', async () => {
    const { alice } = await registerAlice();

    await assertSelectServerPage(alice);
});

test('已开通的账号打开选服页返回 HTML，引用的样式和脚本都能取到，不引用外站文件', async () => {
    const { alice, server } = await registerAlice();
    const chosen = await alice.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });
    assert.equal(chosen.status, 200, chosen.text);

    await assertSelectServerPage(alice);
});

test('服务器列表：待选服的账号看得到暂停注册的服务器并带有标记，没有当前账号时看不到，停用的都不返回', async () => {
    const { alice, server } = await registerAlice();
    const paused = await addServer(app, { name: '暂停注册的服务器', description: '介绍' });
    const inactive = await addServer(app, { name: '停用的服务器' });
    const admin = await loginAsAdmin(app);
    assert.equal((await admin.put(`/api/admin/servers/${paused.id}`, { registrationPaused: true })).status, 200);
    assert.equal((await admin.put(`/api/admin/servers/${inactive.id}`, { isActive: false })).status, 200);

    const forAlice = await alice.get('/api/servers/available');
    const forVisitor = await app.newSession().get('/api/servers/available');

    assert.equal(forAlice.status, 200);
    assert.deepEqual(
        forAlice.data.servers.map(s => [s.id, s.registrationPaused]),
        [[server.id, false], [paused.id, true]],
    );
    assert.equal(forAlice.data.servers[1].description, '介绍');
    assert.equal(forVisitor.status, 200);
    assert.deepEqual(forVisitor.data.servers.map(s => s.id), [server.id]);
});
