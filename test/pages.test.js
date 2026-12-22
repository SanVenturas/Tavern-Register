import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { loginAsAdmin, startTestApp } from './helpers/harness.js';
import { assertUserPage, checkPageAssets } from './helpers/pageAssets.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

test('登录页返回 HTML，引用的样式和脚本都能取到，不引用外部字体', async () => {
    app = await startTestApp();

    const { html, local } = await assertUserPage(app.newSession(), '/login');

    assert.ok(local.some(file => file.endsWith('.js')), '登录页应引用本站脚本');
    assert.ok(!html.includes('用户标识'), '登录页应写“用户名”，不写“用户标识”');
});

test('注册页返回 HTML，引用的样式和脚本都能取到，不引用外部字体', async () => {
    app = await startTestApp();

    const { html, local } = await assertUserPage(app.newSession(), '/register');

    assert.ok(local.some(file => file.endsWith('.js')), '注册页应引用本站脚本');
    assert.ok(!html.includes('用户标识'), '注册页应写“用户名”，不写“用户标识”');
});

test('后台登录页和后台页引用的文件都能取到', async () => {
    app = await startTestApp();
    const admin = await loginAsAdmin(app);

    await checkPageAssets(app.newSession(), app.config.adminLoginPath);
    await checkPageAssets(admin, app.config.adminPanelPath);
});
