import {
    createCredentialFields,
    focusFirstInvalid,
    handleSubmit,
    renderAccountSecret,
    requestJson,
    showMessage,
} from '/portal.js';

/** 已经注册过时，先让用户看清提示再离开 */
const NOTICE_MS = 2000;

const form = document.getElementById('invite-form');
const messageElement = document.getElementById('form-message');
const credentials = createCredentialFields(document.getElementById('credentials'));
let leaving = false;

// 这一页只有站点要求的内容，读不到配置时表单是空的，所以马上说明原因；再次提交会重试
credentials.load().then((loadProblem) => {
    if (loadProblem) showMessage(messageElement, loadProblem);
});

handleSubmit(form, '正在注册…', async () => {
    showMessage(messageElement, '');
    const loadProblem = await credentials.load();
    if (loadProblem) {
        showMessage(messageElement, loadProblem);
        return false;
    }
    credentials.validate();
    if (focusFirstInvalid(form)) return false;

    const { ok, data, message } = await requestJson('/oauth/invite', { body: credentials.values() });
    if (data.isAlreadyRegistered) {
        // 已经在别的标签页注册过：success 是 false，但后端已经登录了那个账号
        showMessage(messageElement, message, { success: true });
        setTimeout(() => leave(data.loginUrl), NOTICE_MS);
        return true;
    }
    if (!ok) {
        showMessage(messageElement, message);
        return false;
    }
    showGeneratedPassword(data);
    return true;
});

window.addEventListener('pageshow', (event) => {
    // 离开后按“返回”，浏览器可能直接恢复离开前的页面；重新加载，不再显示密码
    if (event.persisted && leaving) window.location.reload();
});

function leave(url) {
    leaving = true;
    window.location.assign(url);
}

/** 换成保存密码的页面，一直停留到用户确认 */
function showGeneratedPassword({ handle, generatedPassword, redirectUrl }) {
    renderAccountSecret(document.getElementById('account-secret'), {
        username: handle,
        password: generatedPassword,
        confirmLabel: '我已保存，去选择服务器',
        onConfirm: () => leave(redirectUrl),
    });
    document.getElementById('invite').hidden = true;
    document.getElementById('saved').hidden = false;
    window.scrollTo(0, 0);
    document.getElementById('saved-title').focus({ preventScroll: true });
}
