import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { loginAsAdmin, startTestApp } from './helpers/harness.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

// 后台页在退出登录和会话过期后都是刷新当前页，靠这里的跳转回到配置的登录页
test('退出登录后，打开后台页会跳到配置的后台登录页，后台接口返回 401', async () => {
    app = await startTestApp({ env: { ADMIN_LOGIN_PATH: '/secret-login', ADMIN_PANEL_PATH: '/secret-panel' } });
    const admin = await loginAsAdmin(app);
    assert.equal((await admin.get('/secret-panel')).status, 200);

    assert.equal((await admin.post('/api/admin/logout')).status, 200);

    const page = await admin.get('/secret-panel');
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/secret-login');
    assert.equal((await admin.get('/secret-login')).status, 200);
    assert.equal((await admin.get('/api/admin/stats')).status, 401);
});
