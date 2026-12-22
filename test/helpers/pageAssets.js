import assert from 'node:assert/strict';

/** 引用的文件按扩展名应有的内容类型；取不到的地址可能返回 200 的注册页，所以不能只看状态码 */
const EXPECTED_TYPES = {
    css: /^text\/css\b/,
    js: /^(text|application)\/javascript\b/,
    svg: /^image\/svg\+xml\b/,
    png: /^image\/png\b/,
    ico: /^image\/(x-icon|vnd\.microsoft\.icon)\b/,
};

/**
 * 像浏览器一样打开一个页面，检查它引用的本站文件都能取到、内容类型正确。
 * 地址按浏览器的规则解析：HTML 里的相对于页面地址，样式和脚本里的相对于那个文件自己的地址。
 * 样式里的 @import / url()、脚本里的静态 import 会继续往下查。
 * @param session 已满足页面前提条件的会话（例如已登录、待补交凭证）
 * @param {string} pathname 页面地址
 * @param {number} [options.status] 页面应返回的状态码，错误页用；默认 200
 * @returns {Promise<{ html: string, local: string[], external: string[] }>} external 是引用的外站地址，只收集不请求
 */
export async function checkPageAssets(session, pathname, { status = 200 } = {}) {
    const page = await session.get(pathname, { headers: { accept: 'text/html' } });
    assert.equal(page.status, status, `${pathname} 应返回 ${status}`);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html\b/, `${pathname} 应返回 HTML`);

    // 域名只用来解析相对地址、区分本站和外站
    const origin = 'http://portal.test';
    const pageUrl = new URL(pathname, origin);
    const local = new Set();
    const external = new Set();
    const queue = referencesInHtml(page.text).map(ref => ({ ref, base: pageUrl }));

    while (queue.length) {
        const { ref, base } = queue.shift();
        const url = new URL(ref, base);
        if (url.protocol === 'data:') continue;
        if (url.origin !== origin) {
            external.add(url.href);
            continue;
        }
        if (local.has(url.pathname)) continue;
        local.add(url.pathname);

        const asset = await session.get(url.pathname + url.search, { headers: { accept: '*/*' } });
        const from = `${pathname} 引用的 ${ref}（解析为 ${url.pathname}）`;
        assert.equal(asset.status, 200, `${from} 应能取到`);
        const extension = url.pathname.split('.').pop();
        const expectedType = EXPECTED_TYPES[extension];
        assert.ok(expectedType, `${from} 的扩展名没有对应的内容类型，请补到 EXPECTED_TYPES`);
        assert.match(asset.headers.get('content-type') ?? '', expectedType, `${from} 内容类型不对`);

        const nested = extension === 'css' ? referencesInCss(asset.text)
            : extension === 'js' ? referencesInScript(asset.text)
                : [];
        queue.push(...nested.map(nestedRef => ({ ref: nestedRef, base: url })));
    }

    return { html: page.text, local: [...local], external: [...external] };
}

/**
 * 用户侧页面用这个：除了引用的文件都能取到，还要求至少有一份样式，
 * 并且不引用任何外站文件（外部字体、CDN）。
 */
export async function assertUserPage(session, pathname, options) {
    const result = await checkPageAssets(session, pathname, options);
    assert.ok(result.local.some(file => file.endsWith('.css')), `${pathname} 应引用本站样式`);
    assert.deepEqual(result.external, [], `${pathname} 不应引用外站的字体、样式或脚本`);
    return result;
}

function referencesInHtml(source) {
    const html = source.replace(/<!--[\s\S]*?-->/g, '');
    const refs = [];
    for (const [tag, name] of html.matchAll(/<(link|script|img)\b[^>]*>/gi)) {
        const ref = attribute(tag, name.toLowerCase() === 'link' ? 'href' : 'src');
        if (ref) refs.push(ref);
    }
    for (const [, css] of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
        refs.push(...referencesInCss(css));
    }
    return refs;
}

function attribute(tag, name) {
    const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
    return match?.[1] ?? match?.[2] ?? match?.[3];
}

function referencesInCss(source) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    return [
        ...css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)/gi),
        ...css.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi),
    ].map(match => match[1] ?? match[2] ?? match[3])
        // url(#id) 指向页面内的元素，不是文件
        .filter(ref => ref && !ref.startsWith('#'));
}

function referencesInScript(js) {
    return [...js.matchAll(/^\s*(?:import|export)\b(?:[^'";]*?\bfrom)?\s*['"]([^'"]+)['"]/gm)].map(match => match[1]);
}
