// 第三方登录失败时看到的错误页：四种情况的状态码、提示文字、返回链接，以及页面引用的样式能取到。
// 会话里的临时状态怎么清理在 oauth.test.js 里测。
import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import { addServer, startTestApp } from './helpers/harness.js';
import { assertUserPage } from './helpers/pageAssets.js';

let app;

afterEach(async () => {
    mock.restoreAll();
    await app?.close();
    app = null;
});

/** 走到第三方授权这一步，返回会话和正确的回调地址 */
async function startLogin(clientAddress) {
    const session = app.newSession({ clientAddress });
    const auth = await session.get('/oauth/auth/github');
    const state = new URL(auth.headers.get('location')).searchParams.get('state');
    return { session, callbackUrl: `/oauth/callback/github?code=fake-code&state=${state}` };
}

/** 页面里链接的地址和文字 */
function linksIn(html) {
    return [...html.matchAll(/<a\b[^>]*\shref="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(([, href, text]) => ({ href, text: text.trim() }));
}

function assertBackLink(html, href, text) {
    assert.ok(
        linksIn(html).some(link => link.href === href && link.text === text),
        `错误页应有指向 ${href} 的“${text}”链接`,
    );
}

test('state 校验失败：400 错误页，说明原因，链接回注册页面', async () => {
    app = await startTestApp();
    const { session } = await startLogin();

    const { html } = await assertUserPage(session, '/oauth/callback/github?code=fake-code&state=wrong', { status: 400 });

    assert.match(html, /OAuth 验证失败/);
    assert.match(html, /State 验证失败，请重试。/);
    assertBackLink(html, '/', '返回注册页面');
});

test('没有授权码：400 错误页，说明原因，链接回注册页面', async () => {
    app = await startTestApp();
    const { session, callbackUrl } = await startLogin();

    const { html } = await assertUserPage(session, callbackUrl.replace('code=fake-code&', ''), { status: 400 });

    assert.match(html, /OAuth 授权失败/);
    assert.match(html, /未收到授权码，请重试。/);
    assertBackLink(html, '/', '返回注册页面');
});

test('建档失败：状态码、标题和返回链接按失败原因选', async () => {
    app = await startTestApp({ env: { ENABLE_IP_LIMIT: 'true' } });
    // 本机回环地址不受 IP 限制，换一个访客地址
    const visitor = '127.0.0.2';

    const noServer = await startLogin(visitor);
    const noServerPage = await assertUserPage(noServer.session, noServer.callbackUrl, { status: 503 });
    assert.match(noServerPage.html, /暂无可用服务器，请稍后再试。/);
    assertBackLink(noServerPage.html, '/', '返回首页');

    await addServer(app);
    await app.newSession({ clientAddress: visitor }).post('/register', { handle: 'alice', name: 'Alice' });
    const ipUsed = await startLogin(visitor);
    const ipUsedPage = await assertUserPage(ipUsed.session, ipUsed.callbackUrl, { status: 403 });
    assert.match(ipUsedPage.html, /注册受限/);
    assert.match(ipUsedPage.html, /每个 IP 只能注册一次。/);
    assertBackLink(ipUsedPage.html, '/login', '返回登录');
});

test('处理过程出错：500 错误页，错误内容转义后按文字显示，链接回登录页', async () => {
    app = await startTestApp();
    mock.method(console, 'error', () => {});
    mock.method(app.oauth, 'exchangeCode', async () => {
        throw new Error('<img src=x onerror="alert(1)"> & \'坏了\'');
    });
    const { session, callbackUrl } = await startLogin();

    const { html } = await assertUserPage(session, callbackUrl, { status: 500 });

    assert.ok(html.includes('注册失败: &lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;坏了&#39;'));
    assert.ok(!html.includes('<img'), '错误内容不应变成页面元素');
    assertBackLink(html, '/login', '返回登录');
});

test('处理过程出错但没有错误说明时，500 错误页显示通用提示', async () => {
    app = await startTestApp();
    mock.method(console, 'error', () => {});
    mock.method(app.oauth, 'exchangeCode', async () => {
        throw new Error();
    });
    const { session, callbackUrl } = await startLogin();

    const { html } = await assertUserPage(session, callbackUrl, { status: 500 });

    assert.match(html, /注册失败: 注册失败，请稍后再试/);
});
