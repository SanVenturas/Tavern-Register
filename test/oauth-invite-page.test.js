// 补交凭证页：第三方登录成功、还没有账号的会话打开它时，页面和它引用的样式、脚本都能取到。
// 提交后的建档和响应字段在 oauth.test.js 里测。
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, oauthLogin, startTestApp } from './helpers/harness.js';
import { assertUserPage } from './helpers/pageAssets.js';

let app;

afterEach(async () => {
    await app?.close();
    app = undefined;
});

test('补交凭证页返回 HTML，引用的样式和脚本都能取到，不引用外部字体，不出现内部用词', async () => {
    app = await startTestApp({ env: { REQUIRE_EMAIL_VERIFICATION: 'true', REQUIRE_INVITE_CODE: 'true' } });
    await addServer(app);
    const { session, callback } = await oauthLogin(app, 'github', { id: '42', username: 'octo', displayName: 'Octo' });
    assert.equal(callback.headers.get('location'), '/oauth/invite');

    const { html, local } = await assertUserPage(session, '/oauth/invite');

    assert.ok(local.some(file => file.endsWith('.js')), '补交凭证页应引用本站脚本');
    for (const term of ['补交凭证', '注册凭证', '建档', '待选服']) {
        assert.ok(!html.includes(term), `页面上不应出现内部用词“${term}”`);
    }
});
