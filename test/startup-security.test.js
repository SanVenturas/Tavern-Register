import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loginAsAdmin, startTestApp } from './helpers/harness.js';

test('未设置管理员密码时，创建应用报错并指出 ADMIN_PANEL_PASSWORD', async () => {
    await assert.rejects(
        startTestApp({ env: { ADMIN_PANEL_PASSWORD: undefined } }),
        /ADMIN_PANEL_PASSWORD/,
    );
});

test('管理员密码是默认的 admin123 时，创建应用报错并指出 ADMIN_PANEL_PASSWORD', async () => {
    await assert.rejects(
        startTestApp({ env: { ADMIN_PANEL_PASSWORD: 'admin123' } }),
        /ADMIN_PANEL_PASSWORD/,
    );
});

test('未设置会话密钥时，创建应用报错并指出 SESSION_SECRET', async () => {
    await assert.rejects(
        startTestApp({ env: { SESSION_SECRET: undefined } }),
        /SESSION_SECRET/,
    );
});

for (const knownSecret of [
    // 代码里曾经的默认值
    'tavern-register-secret-change-in-production',
    // .env.example 和 README 里曾经给出的示例值
    '1c3561585f573c24596d81af7dbc1c2a6e085378b9eb4a3fb4bdbd096dacf7b6',
]) {
    test(`会话密钥是公开的默认值 ${knownSecret.slice(0, 12)}… 时，创建应用报错并指出 SESSION_SECRET`, async () => {
        await assert.rejects(
            startTestApp({ env: { SESSION_SECRET: knownSecret } }),
            /SESSION_SECRET/,
        );
    });
}

test('管理员密码和会话密钥都已安全设置时，应用正常创建，管理员能用该密码登录', async () => {
    const app = await startTestApp();
    try {
        await loginAsAdmin(app);
    } finally {
        await app.close();
    }
});
