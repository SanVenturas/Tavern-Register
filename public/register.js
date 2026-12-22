import {
    createCredentialFields,
    focusFirstInvalid,
    handleSubmit,
    kebabUsername,
    renderAccountSecret,
    requestJson,
    setFieldError,
    showMessage,
} from '/portal.js';

const form = document.getElementById('register-form');
const nameInput = document.getElementById('name');
const usernameInput = document.getElementById('username');
const usernameHint = document.getElementById('username-hint');
const passwordInput = document.getElementById('password');
const showPasswordButton = document.getElementById('show-password');
const confirmField = document.getElementById('confirm-field');
const confirmInput = document.getElementById('confirm');
const messageElement = document.getElementById('form-message');

const credentials = createCredentialFields(document.getElementById('credentials'));
const defaultUsernameHint = usernameHint.textContent;
let leaving = false;

nameInput.addEventListener('input', () => setFieldError(nameInput, ''));
usernameInput.addEventListener('input', previewUsername);
passwordInput.addEventListener('input', updateConfirmField);
confirmInput.addEventListener('input', () => setFieldError(confirmInput, ''));

showPasswordButton.addEventListener('click', () => {
    const visible = passwordInput.type === 'password';
    passwordInput.type = visible ? 'text' : 'password';
    confirmInput.type = passwordInput.type;
    showPasswordButton.setAttribute('aria-pressed', String(visible));
});

handleSubmit(form, '正在注册…', async () => {
    showMessage(messageElement, '');
    // 站点要求哪些内容还没读到时，不能提交
    const loadProblem = await credentials.load();
    if (loadProblem) {
        showMessage(messageElement, loadProblem);
        return false;
    }
    validate();
    if (focusFirstInvalid(form)) return false;

    const result = await requestJson('/register', {
        body: {
            name: nameInput.value.trim(),
            handle: kebabUsername(usernameInput.value),
            password: enteredPassword(),
            ...credentials.values(),
        },
    });
    if (!result.ok) {
        showMessage(messageElement, result.message);
        return false;
    }

    passwordInput.value = '';
    confirmInput.value = '';
    const { handle, generatedPassword, redirectUrl } = result.data;
    if (generatedPassword) {
        showGeneratedPassword(handle, generatedPassword, redirectUrl);
    } else {
        showMessage(messageElement, '注册成功，正在跳转…', { success: true });
        leave(redirectUrl);
    }
    return true;
});

window.addEventListener('pageshow', (event) => {
    if (event.persisted && leaving) {
        // 离开后按“返回”，浏览器可能直接恢复离开前的页面；重新加载，不再显示密码
        window.location.reload();
        return;
    }
    // 刷新或返回时，浏览器可能保留了填过的内容
    if (usernameInput.value) previewUsername();
    updateConfirmField();
});

function leave(url) {
    leaving = true;
    window.location.assign(url);
}

/** 后端会去掉密码首尾的空格，只有空格时等于没填 */
function enteredPassword() {
    return passwordInput.value.trim();
}

/** 填了密码才需要再输一次 */
function updateConfirmField() {
    confirmField.hidden = !enteredPassword();
    if (confirmField.hidden) confirmInput.value = '';
    setFieldError(confirmInput, '');
}

/** 在用户名下方显示注册后真正用来登录的用户名 */
function previewUsername() {
    const entered = usernameInput.value.trim();
    const username = kebabUsername(entered);
    setFieldError(usernameInput, entered && !username ? '用户名至少要有一个字母或数字。' : '');

    if (!username) {
        usernameHint.textContent = defaultUsernameHint;
    } else if (username === entered) {
        usernameHint.textContent = '这就是你登录用的用户名。';
    } else {
        const name = document.createElement('b');
        name.textContent = username;
        usernameHint.replaceChildren('登录时请用：', name);
    }
}

function validate() {
    setFieldError(nameInput, nameInput.value.trim() ? '' : '请输入显示名称。');
    previewUsername();
    if (!usernameInput.value.trim()) setFieldError(usernameInput, '请输入用户名。');
    setFieldError(confirmInput, confirmProblem());
    credentials.validate();
}

function confirmProblem() {
    if (!enteredPassword()) return '';
    if (!confirmInput.value) return '请再输一次密码。';
    return confirmInput.value.trim() === enteredPassword() ? '' : '两次输入的密码不一样。';
}

/** 换成保存密码的页面，一直停留到用户确认 */
function showGeneratedPassword(username, password, redirectUrl) {
    renderAccountSecret(document.getElementById('account-secret'), {
        username,
        password,
        confirmLabel: '我已保存，去选择服务器',
        onConfirm: () => leave(redirectUrl),
    });
    document.getElementById('register').hidden = true;
    document.getElementById('saved').hidden = false;
    window.scrollTo(0, 0);
    document.getElementById('saved-title').focus({ preventScroll: true });
}
