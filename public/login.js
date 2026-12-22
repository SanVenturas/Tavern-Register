import {
    handleSubmit,
    kebabUsername,
    lookedUpUsername,
    renderOAuthLinks,
    requestJson,
    setFieldError,
    showMessage,
    takeLogoutProvider,
} from '/portal.js';

const form = document.getElementById('login-form');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const messageElement = document.getElementById('form-message');
const suggestionElement = document.getElementById('username-suggestion');
const oauthSection = document.getElementById('oauth');

renderOAuthLinks(document.getElementById('oauth-links')).then((count) => {
    oauthSection.hidden = count === 0;
});

const logoutProvider = takeLogoutProvider();
if (logoutProvider) {
    document.getElementById('logout-reminder').textContent =
        `已退出。这个浏览器里可能还登录着 ${logoutProvider}，如果是共用设备，请到 ${logoutProvider} 也退出。`;
}

usernameInput.addEventListener('input', () => {
    setFieldError(usernameInput, '');
    // 提示是针对上次提交的用户名给的，改了就不再适用
    suggestionElement.replaceChildren();
});
passwordInput.addEventListener('input', () => setFieldError(passwordInput, ''));

handleSubmit(form, '正在登录…', async () => {
    showMessage(messageElement, '');
    suggestionElement.replaceChildren();
    if (!validate()) return false;

    // 按输入的原文提交：旧账号和从服务器同步来的账号，用户名可能不符合转换规则
    const username = usernameInput.value;
    const result = await requestJson('/api/login', {
        body: { handle: username, password: passwordInput.value },
    });

    if (!result.ok) {
        showMessage(messageElement, result.message);
        if (result.status === 401 && usernameInput.value === username) {
            suggestUsername(username);
        }
        return false;
    }

    showMessage(messageElement, '登录成功，正在跳转…', { success: true });
    window.location.assign(result.data.redirectUrl);
    return true;
});

// 登录后按“返回”时，浏览器可能直接恢复跳转前的页面；重新加载，由后端决定该去哪
window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.reload();
});

/** 检查有没有漏填，焦点移到第一个漏填的输入框 */
function validate() {
    setFieldError(usernameInput, usernameInput.value.trim() ? '' : '请输入用户名。');
    setFieldError(passwordInput, passwordInput.value.trim() ? '' : '请输入密码。');
    const firstInvalid = form.querySelector('[aria-invalid="true"]');
    if (firstInvalid) firstInvalid.focus();
    return !firstInvalid;
}

/**
 * 注册时用户名会被转换，用注册时的原文登录会失败，这时提示可能的用户名。
 * 转换结果就是后端刚查过的用户名时不提示：换过去也还是同一个。
 */
function suggestUsername(username) {
    const converted = kebabUsername(username);
    if (!converted || converted === lookedUpUsername(username)) return;

    const text = document.createElement('span');
    const name = document.createElement('b');
    name.textContent = converted;
    text.append('你的用户名可能是 ', name);

    const fillButton = document.createElement('button');
    fillButton.type = 'button';
    fillButton.className = 'button';
    fillButton.textContent = '填入这个用户名';
    fillButton.addEventListener('click', () => {
        usernameInput.value = converted;
        passwordInput.focus();
        showMessage(messageElement, '');
        suggestionElement.replaceChildren();
    });

    suggestionElement.replaceChildren(text, fillButton);
}
