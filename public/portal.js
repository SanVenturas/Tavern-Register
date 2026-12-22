/** 用户侧页面共用的行为。页面脚本用 <script type="module"> 引入，再从这里 import。 */

/**
 * 发一个 JSON 请求；传了 body 就用 POST，body 是 FormData 时按文件上传的格式发送。不抛异常，失败时 message 一定有可以直接显示的文字。
 * 后端给的 message 原样返回，显示时按文字处理（textContent），不要当 HTML。
 * @returns {Promise<{ ok: boolean, status: number, data: object, message: string }>} 没连上服务器时 status 为 0
 */
export async function requestJson(url, { body } = {}) {
    const options = { headers: { Accept: 'application/json' } };
    if (body !== undefined) {
        options.method = 'POST';
        if (body instanceof FormData) {
            options.body = body;
        } else {
            options.headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(body);
        }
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

/**
 * 后端登录时实际查找的用户名，规则和 src/sillyTavernClient.js 的 normalizeHandle 一致。
 * 只用来判断要不要提示，不改变提交的内容。
 */
export function lookedUpUsername(value) {
    return value.trim().replace(/[^a-zA-Z0-9-_]/g, '-').toLowerCase();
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

/** 第三方登录的用户退出时，选服页把提供商名称记在 sessionStorage 里，登录页取出来提醒一次 */
const LOGOUT_PROVIDER_KEY = 'logoutProviderName';

export function rememberLogoutProvider(name) {
    sessionStorage.setItem(LOGOUT_PROVIDER_KEY, name);
}

/** 取出并清掉；没有时返回 null */
export function takeLogoutProvider() {
    const name = sessionStorage.getItem(LOGOUT_PROVIDER_KEY);
    sessionStorage.removeItem(LOGOUT_PROVIDER_KEY);
    return name;
}

/** 把焦点移到 form 里第一个出错的输入框；没有出错的返回 false */
export function focusFirstInvalid(form) {
    const input = form.querySelector('[aria-invalid="true"]');
    if (input) input.focus();
    return Boolean(input);
}

/* ---------- 站点要求的邮箱、验证码、邀请码 ---------- */

/** 和后端 src/registration.js 的 EMAIL_PATTERN 一致 */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 同一邮箱两次发送之间的间隔，和后端 src/emailService.js 的冷却时间一致 */
export const RESEND_SECONDS = 60;

const EMAIL_FIELDS = `
    <div class="field">
        <label for="email">邮箱</label>
        <div class="field-row">
            <input id="email" name="email" type="email" maxlength="256" required
                autocomplete="email" aria-describedby="email-error email-hint">
            <button id="send-code" type="button" class="button">发送验证码</button>
        </div>
        <p id="email-error" class="field-error"></p>
        <p id="email-hint" class="field-hint">每个邮箱只能注册一个账号。</p>
        <p id="send-code-message" class="form-message" role="alert"></p>
    </div>
    <div class="field">
        <label for="email-code">邮箱验证码</label>
        <input id="email-code" name="emailCode" type="text" maxlength="10" required
            inputmode="numeric" autocomplete="one-time-code" aria-describedby="email-code-error email-code-hint">
        <p id="email-code-error" class="field-error"></p>
        <p id="email-code-hint" class="field-hint">6 位数字，10 分钟内有效。</p>
    </div>`;

const INVITE_CODE_FIELD = `
    <div class="field">
        <label for="invite-code">邀请码</label>
        <input id="invite-code" name="inviteCode" type="text" maxlength="32" required
            autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false"
            aria-describedby="invite-code-error invite-code-hint">
        <p id="invite-code-error" class="field-error"></p>
        <p id="invite-code-hint" class="field-hint">不区分大小写。</p>
    </div>`;

/**
 * 读取站点配置，把要求填写的邮箱、验证码、邀请码放进 container（包括发送验证码按钮）；都不要求时 container 保持隐藏。
 * 提交时依次调用 load、validate、values。
 */
export function createCredentialFields(container) {
    let emailInput = null;
    let emailCodeInput = null;
    let inviteCodeInput = null;
    let loading = null;

    async function render() {
        const { ok, data, message } = await requestJson('/api/config');
        if (!ok) {
            loading = null;
            return message;
        }
        container.innerHTML = (data.requireEmailVerification ? EMAIL_FIELDS : '')
            + (data.requireInviteCode ? INVITE_CODE_FIELD : '');
        container.hidden = !container.firstElementChild;

        emailInput = container.querySelector('#email');
        emailCodeInput = container.querySelector('#email-code');
        inviteCodeInput = container.querySelector('#invite-code');
        for (const input of container.querySelectorAll('input')) {
            input.addEventListener('input', () => setFieldError(input, ''));
        }
        if (emailInput) {
            setupSendCode(
                emailInput,
                container.querySelector('#send-code'),
                container.querySelector('#send-code-message'),
            );
        }
        return '';
    }

    /** 读取配置并放好输入框，只会成功一次；失败时返回原因，再次调用会重试 */
    function load() {
        if (!loading) loading = render();
        return loading;
    }

    load();

    return {
        load,
        /** 检查漏填和格式，错误显示在各自的输入框旁边 */
        validate() {
            if (emailInput) {
                setFieldError(emailInput, emailProblem(emailInput.value));
                setFieldError(emailCodeInput, emailCodeProblem(withoutSpaces(emailCodeInput.value)));
            }
            if (inviteCodeInput) {
                setFieldError(inviteCodeInput, inviteCodeInput.value.trim() ? '' : '请输入邀请码。');
            }
        },
        /** 要提交的字段；站点不要求的不包含在内 */
        values() {
            return {
                ...(emailInput && { email: emailInput.value.trim(), emailCode: withoutSpaces(emailCodeInput.value) }),
                ...(inviteCodeInput && { inviteCode: inviteCodeInput.value.trim() }),
            };
        },
    };
}

function emailProblem(value) {
    const email = value.trim();
    if (!email) return '请输入邮箱。';
    return EMAIL_PATTERN.test(email) ? '' : '邮箱格式不正确。';
}

function emailCodeProblem(code) {
    if (!code) return '请输入邮箱验证码。';
    return /^\d{6}$/.test(code) ? '' : '请输入 6 位数字的验证码。';
}

/** 从邮件里复制的验证码可能带空格 */
function withoutSpaces(value) {
    return value.replace(/\s/g, '');
}

/** 点一次就发送验证码；成功后倒计时，期间不能重发。按钮和提交按钮一样用 aria-disabled，不丢焦点 */
function setupSendCode(emailInput, button, messageElement) {
    const label = button.textContent;

    function lock(text) {
        button.textContent = text;
        button.setAttribute('aria-disabled', 'true');
    }

    function unlock() {
        button.textContent = label;
        button.removeAttribute('aria-disabled');
    }

    function startCountdown() {
        // 按时刻算剩余秒数：切去邮箱应用时，手机浏览器会暂停计时器
        const end = Date.now() + RESEND_SECONDS * 1000;
        const timer = setInterval(update, 1000);
        update();

        function update() {
            const seconds = Math.ceil((end - Date.now()) / 1000);
            if (seconds > 0) {
                lock(`${seconds} 秒后重发`);
            } else {
                clearInterval(timer);
                unlock();
            }
        }
    }

    button.addEventListener('click', async () => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        showMessage(messageElement, '');
        const problem = emailProblem(emailInput.value);
        setFieldError(emailInput, problem);
        if (problem) {
            emailInput.focus();
            return;
        }

        lock('正在发送…');
        const { ok, message } = await requestJson('/api/email/send-code', { body: { email: emailInput.value.trim() } });
        showMessage(messageElement, message, { success: ok });
        if (ok) {
            startCountdown();
        } else {
            unlock();
        }
    });
}

/* ---------- 系统生成的密码 ---------- */

/**
 * 在 container 里显示用户名和系统生成的密码：各自的复制按钮、只显示一次的提醒和确认按钮。
 * 会一直显示到用户点确认，这时调用 onConfirm，由页面决定跳走还是收起。标题由页面自己写。
 */
export function renderAccountSecret(container, { username, password, confirmLabel, onConfirm }) {
    const status = document.createElement('p');
    status.className = 'secret-status';
    status.setAttribute('role', 'status');

    const list = document.createElement('dl');
    list.className = 'secret';
    list.append(secretRow('用户名', username, status), secretRow('密码', password, status));

    const warning = document.createElement('p');
    warning.className = 'secret-warning';
    warning.textContent = '密码只显示这一次，离开后无法再查看。';

    const confirmButton = document.createElement('button');
    confirmButton.type = 'button';
    confirmButton.className = 'button button-primary button-block';
    confirmButton.textContent = confirmLabel;
    confirmButton.addEventListener('click', onConfirm);

    container.replaceChildren(list, status, warning, confirmButton);
}

function secretRow(name, value, status) {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = name;
    const detail = document.createElement('dd');
    const text = document.createElement('span');
    text.className = 'secret-value';
    text.textContent = value;

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'button';
    copyButton.textContent = '复制';
    copyButton.setAttribute('aria-label', `复制${name}`);
    copyButton.addEventListener('click', async () => {
        const copied = await copyText(text);
        // 先清空：连续两次结果一样时，读屏也会再读一遍
        showMessage(status, '');
        requestAnimationFrame(() => showMessage(
            status,
            copied ? `${name}已复制。` : `没能自动复制${name}。文字已经选中，请手动复制；在手机上可以长按文字。`,
            { success: copied },
        ));
    });

    detail.append(text, copyButton);
    row.append(term, detail);
    return row;
}

/** 复制 element 里的文字，返回是否成功；失败时文字保持选中，方便手动复制 */
async function copyText(element) {
    try {
        await navigator.clipboard.writeText(element.textContent);
        return true;
    } catch {
        // 没有 HTTPS 的站点和部分内置浏览器用不了剪贴板接口，改用旧的复制命令
        const selection = window.getSelection();
        selection.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(element);
        selection.addRange(range);
        const copied = document.execCommand('copy');
        if (copied) selection.removeAllRanges();
        return copied;
    }
}
