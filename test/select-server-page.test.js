import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, startTestApp } from './helpers/harness.js';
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
    const chosen = await alice.post('/api/users/bind-server', { serverId: server.id });
    assert.equal(chosen.status, 200, chosen.text);

    await assertSelectServerPage(alice);
});
