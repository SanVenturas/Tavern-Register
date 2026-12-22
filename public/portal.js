/** 用户侧页面共用的行为。页面脚本用 <script type="module"> 引入，再从这里 import。 */

/**
 * 发一个 JSON 请求；传了 body 就用 POST。不抛异常，失败时 message 一定有可以直接显示的文字。
 * 后端给的 message 原样返回，显示时按文字处理（textContent），不要当 HTML。
 * @returns {Promise<{ ok: boolean, status: number, data: object, message: string }>} 没连上服务器时 status 为 0
 */
export async function requestJson(url, { body } = {}) {
    const options = { headers: { Accept: 'application/json' } };
    if (body !== undefined) {
        options.method = 'POST';
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
    }

    let response;
    try {
        response = await fetch(url, options);
    } catch {
        return { ok: false, status: 0, data: {}, message: '连接不上服务器，请检查网络后重试。' };
    }

    let data;
    try {
        data = await response.json();
    } catch {
        // 不是 JSON：多半是反向代理返回的错误页
        return { ok: false, status: response.status, data: {}, message: '服务器没有正常响应，请稍后重试。' };
    }

    const ok = response.ok && data.success !== false;
    return { ok, status: response.status, data, message: data.message || (ok ? '' : '操作失败，请稍后重试。') };
}

/**
 * 把用户名转换成 kebab-case：字母和数字之间加短横线，其他字符换成短横线，最多 64 个字符（见 ADR 0002）。
 * 没有任何字母或数字时返回空字符串。
 */
export function kebabUsername(value) {
    return value
        .trim()
        .toLowerCase()
        .replace(/([a-z])([0-9])/g, '$1-$2')
        .replace(/([0-9])([a-z])/g, '$1-$2')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}

/** 显示提交结果；message 为空时清除。element 需要带 role="alert"，读屏才会读出来。 */
export function showMessage(element, message, { success = false } = {}) {
    element.textContent = message;
    element.classList.toggle('is-success', success);
}

/**
 * 在输入框旁边显示错误；message 为空时清除。
 * 错误写进输入框 aria-describedby 指向的第一个元素。
 */
export function setFieldError(input, message) {
    const [errorId] = input.getAttribute('aria-describedby').split(' ');
    document.getElementById(errorId).textContent = message;
    if (message) {
        input.setAttribute('aria-invalid', 'true');
    } else {
        input.removeAttribute('aria-invalid');
    }
}

/**
 * 处理表单提交：处理期间按钮显示 busyLabel，再次提交会被忽略。
 * 按钮用 aria-disabled 而不是 disabled，免得键盘焦点丢失。
 * submit 返回 true 表示页面即将跳走，按钮保持处理中的状态。
 */
export function handleSubmit(form, busyLabel, submit) {
    const button = form.querySelector('button[type="submit"]');
    const label = button.textContent;
    let busy = false;

    function setBusy(value) {
        busy = value;
        button.textContent = busy ? busyLabel : label;
        if (busy) {
            button.setAttribute('aria-disabled', 'true');
        } else {
            button.removeAttribute('aria-disabled');
        }
    }

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        let leaving = false;
        try {
            leaving = await submit() === true;
        } finally {
            if (!leaving) setBusy(false);
        }
    });
}

/**
 * 把站点启用的第三方登录按钮放进 container，返回按钮个数。
 * 没有启用或读取失败时返回 0，由页面决定是否隐藏整块。
 */
export async function renderOAuthLinks(container) {
    const { data } = await requestJson('/oauth/providers');
    const links = (data.providers || []).map((provider) => {
        const link = document.createElement('a');
        link.className = 'button button-block';
        link.href = `/oauth/auth/${encodeURIComponent(provider.id)}`;
        link.textContent = `使用 ${provider.name} 登录`;
        return link;
    });
    container.replaceChildren(...links);
    return links.length;
}
