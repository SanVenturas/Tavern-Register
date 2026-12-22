/** 把文本转义后放进 HTML */
function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 第三方登录失败时的错误页，外观和登录页一致（public/login.html、public/portal.css）。
 * 页面地址是 /oauth/callback/…，引用样式要用以 / 开头的绝对路径。
 * 传入的内容都按文字显示，由这里转义。
 * @param {object} page
 * @param {string} page.title 浏览器标签上的标题
 * @param {string} page.heading 页面上的标题
 * @param {string} page.message 失败原因
 * @param {string} page.backUrl 返回链接的地址
 * @param {string} page.backText 返回链接的文字
 * @returns {string} 完整的 HTML
 */
export function renderOAuthErrorPage({ title, heading, message, backUrl, backText }) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="theme-color" content="#f7e7bd" media="(prefers-color-scheme: light)">
    <meta name="theme-color" content="#2a2119" media="(prefers-color-scheme: dark)">
    <title>${escapeHtml(title)} - TavernRegister</title>
    <link rel="stylesheet" href="/portal.css">
</head>
<body>
    <div class="spread">
        <header class="intro">
            <svg class="intro-art" viewBox="16 26 288 154" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round">
                <path d="M160 160C124 137 72 133 18 144v12c54-11 106-7 142 16 36-23 88-27 142-16v-12c-54-11-106-7-142 16z" fill="var(--leaf)" stroke="var(--ink)" stroke-width="3"/>
                <path d="M160 52C124 29 72 25 18 36v108c54-11 106-7 142 16 36-23 88-27 142-16V36c-54-11-106-7-142 16z" fill="var(--surface)" stroke="var(--ink)" stroke-width="3"/>
                <path d="M160 52v108" fill="none" stroke="var(--ink)" stroke-width="2"/>
                <path d="M42 62c32-4 64-1 94 11M42 82c32-4 64-1 94 11M42 102c32-4 64-1 94 11M42 122c20-2 40-2 58 2M184 73c12-5 24-8 36-10M184 93c10-4 20-7 30-9" fill="none" stroke="var(--muted)" stroke-width="2"/>
                <path d="M262 33v56l10-9 10 9V34" fill="var(--ribbon)"/>
                <path d="M196 124c2-34 22-58 58-68-2 14-7 24-15 31 3 0 6 0 9-1-8 18-24 29-45 30z" fill="var(--quill)"/>
                <path d="M190 134c10-26 26-46 48-62" fill="none" stroke="var(--ink)" stroke-width="2.5"/>
            </svg>
            <p class="intro-title"><span>这一页</span><span>没有翻过去</span></p>
            <p class="intro-body">第三方登录没有完成。原因写在右边，看过之后可以从那里返回。</p>
        </header>

        <main class="sheet">
            <h1>${escapeHtml(heading)}</h1>
            <p class="failure-reason" role="alert">${escapeHtml(message)}</p>
            <a class="button button-primary button-block" href="${escapeHtml(backUrl)}">${escapeHtml(backText)}</a>
        </main>

        <footer class="colophon">
            <a href="https://github.com/SanVenturas/Tavern-Register" target="_blank" rel="noopener">
                <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
                Tavern-Register
            </a>
        </footer>
    </div>
</body>
</html>
`;
}
