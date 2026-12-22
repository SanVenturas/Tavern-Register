import {
    focusFirstInvalid,
    rememberLogoutProvider,
    renderAccountSecret,
    renderOAuthLinks,
    requestJson,
    setFieldError,
    showMessage,
} from '/portal.js';

const byId = (id) => document.getElementById(id);

const title = byId('title');
const secretView = byId('secret');
const serverList = byId('servers');
const confirmDialog = byId('confirm-dialog');
const passwordDialog = byId('password-dialog');
const passwordInput = byId('password');
const confirmInput = byId('confirm');
const showPasswordButton = byId('show-password');
const enterLink = byId('enter');
const downloadButton = byId('download-backup');
const restoreButton = byId('restore-backup');
const backupFileInput = byId('backup-file');
const backupMessage = byId('backup-message');
const logoutButton = byId('logout');
const logoutMessage = byId('logout-message');

/** 当前账号，字段见 /api/user/status。只成功读取一次：系统生成的密码只会返回这一次 */
let account = null;

/** 是否正在处理一个操作，见 runExclusive */
let busy = false;

load();

byId('retry').addEventListener('click', reload);

// 离开后按“返回”，浏览器可能直接恢复离开前的页面；重新加载，显示最新的状态。
// 还没确认保存的密码重新加载后就看不到了，所以只要没有退出或换账号就留着
window.addEventListener('pageshow', async (event) => {
    if (!event.persisted) return;
    if (!secretView.hidden) {
        secretView.hidden = true;
        const { status, data } = await requestJson('/api/user/status');
        // status 为 0 是没连上服务器，不知道有没有退出
        if (status === 0 || data.handle === account.handle) {
            secretView.hidden = false;
            return;
        }
    }
    window.location.reload();
});

/* ---------- 加载，决定显示哪一块 ---------- */

async function load() {
    if (!account) {
        const { ok, status, data, message } = await requestJson('/api/user/status');
        if (status === 401) return showSignedOut();
        if (status === 404) {
            return showNotice('这个账号已经不存在', '可能已被管理员删除。', { linkLabel: '重新注册', href: '/register' });
        }
        if (!ok) return showNotice('加载失败', message, { retry: true });
        account = data;
        byId('account-name').textContent = account.handle;
        byId('account').hidden = false;
    }
    // 先保存密码再选服：选服成功后会离开这个页面，密码就看不到了
    if (account.generatedPassword) return showSecret();

    const { ok, data, message } = await requestJson('/api/servers/available');
    if (!ok) return showNotice('服务器列表加载失败', message, { retry: true });
    if (account.registrationStatus === 'active') {
        showMyServer(data.servers.find(server => server.id === account.serverId));
    } else {
        showServers(data.servers);
    }
}

/** 重新加载；刚才点的按钮会消失，所以先把焦点移到标题 */
function reload() {
    showView('loading');
    title.focus();
    load();
}

/** 只显示其中一块，其余的隐藏；lead 是标题下面的说明 */
function showView(id, lead = '') {
    for (const view of document.querySelectorAll('.catalog-view')) {
        view.hidden = view.id !== id;
    }
    // 密码只显示这一次，确认保存之前不能退出；还在加载时不知道有没有密码要显示
    logoutButton.hidden = id === 'loading' || id === 'secret';
    byId('lead').textContent = lead;
    byId('lead').hidden = !lead;
}

function showNotice(heading, text, { retry = false, linkLabel = '', href = '' } = {}) {
    byId('notice-title').textContent = heading;
    byId('notice-text').textContent = text;
    byId('retry').hidden = !retry;
    const link = byId('notice-link');
    link.hidden = !href;
    link.textContent = linkLabel;
    link.href = href;
    showView('notice');
}

function showSignedOut() {
    showNotice('登录已过期', '请重新登录后继续。', { linkLabel: '去登录', href: '/login' });
    logoutButton.hidden = true;
}

logoutButton.addEventListener('click', () => {
    showMessage(logoutMessage, '');
    runExclusive(logoutButton, '正在退出…', async () => {
        const { ok, data, message } = await requestJson('/api/logout', { body: {} });
        if (!ok) {
            showMessage(logoutMessage, message);
            return false;
        }
        if (data.oauthProviderName) rememberLogoutProvider(data.oauthProviderName);
        // 不留下选服页的历史记录，按“返回”不会回到这里
        window.location.replace(data.redirectUrl);
        return true;
    });
});

function showSecret() {
    renderAccountSecret(byId('account-secret'), {
        username: account.handle,
        password: account.generatedPassword,
        confirmLabel: '我已保存，去选择服务器',
        onConfirm() {
            delete account.generatedPassword;
            byId('account-secret').replaceChildren();
            reload();
        },
    });
    showView('secret');
}

/* ---------- 待选服：列表和选择 ---------- */

function showServers(servers) {
    if (servers.length === 0) {
        showNotice('现在没有可用的服务器', '请联系管理员，或者晚一点再来看看。', { retry: true });
        return;
    }
    serverList.replaceChildren(...servers.map(serverRow));
    showView('servers', servers.every(server => server.registrationPaused)
        ? '所有服务器都暂停了注册，现在不能选择。请联系管理员，或者晚一点再来看看。'
        : '点开一台看看介绍。选定后不能自己更换。');
}

function serverRow(server) {
    const row = byId('server-template').content.firstElementChild.cloneNode(true);
    const toggle = row.querySelector('.server-toggle');
    const details = row.querySelector('.server-details');
    const chooseButton = row.querySelector('.server-choose');

    row.classList.toggle('is-paused', server.registrationPaused);
    row.querySelector('.server-name').textContent = server.name;
    row.querySelector('.server-count').textContent = server.registrationPaused
        ? '暂停注册'
        : `${server.registeredUserCount} 人已注册`;
    row.querySelector('.server-info').append(serverInfo(server));
    row.querySelector('.server-paused').hidden = !server.registrationPaused;
    details.id = `server-${server.id}`;
    toggle.setAttribute('aria-controls', details.id);

    toggle.addEventListener('click', () => {
        expandRow(details.hidden ? row : null);
        // 上面的一台收起后，这一行可能被推到屏幕外
        toggle.scrollIntoView({ block: 'nearest' });
    });
    chooseButton.hidden = server.registrationPaused;
    chooseButton.addEventListener('click', () => chooseServer(server, row, chooseButton));
    return row;
}

/** 展开这一行，收起其他行；传 null 时全部收起 */
function expandRow(expanded) {
    for (const row of serverList.children) {
        row.querySelector('.server-toggle').setAttribute('aria-expanded', String(row === expanded));
        row.querySelector('.server-details').hidden = row !== expanded;
    }
}

/** 介绍、公告、提供方、维护者、联系方式，都按文字放进页面；没填的不显示 */
function serverInfo(server) {
    const info = byId('server-info-template').content.cloneNode(true);
    for (const element of info.querySelectorAll('[data-field]')) {
        const value = server[element.dataset.field];
        if (value) {
            element.textContent = value;
        } else {
            // 介绍没有 data-optional：没填时保留模板里的说明
            element.closest('[data-optional]')?.remove();
        }
    }
    const facts = info.querySelector('dl');
    if (!facts.firstElementChild) facts.remove();
    return info;
}

async function chooseServer(server, row, button) {
    if (busy) return;
    const messageElement = row.querySelector('.form-message');
    showMessage(messageElement, '');
    const confirmed = await askConfirm({
        opener: button,
        heading: `选择「${server.name}」？`,
        text: `系统会用你的用户名 ${account.handle} 在这台服务器上开号。选定后不能自己更换。`,
        confirmLabel: '确定选择',
    });
    if (!confirmed) return;

    await runExclusive(button, '正在开号…', async () => {
        let result = await openAccount(server.id);
        while (result.data.needsPassword) {
            const password = await askNewPassword(server, result.message, button);
            if (!password) return false;
            result = await openAccount(server.id, password);
        }

        if (result.ok) {
            showMessage(messageElement, '开号成功，正在进入服务器…', { success: true });
            window.location.assign(result.data.loginUrl);
            return true;
        }
        if (result.data.needsOAuth) {
            await showOAuth(result.message);
        } else if (result.status === 401) {
            showSignedOut();
        } else {
            showMessage(messageElement, result.message);
            // 等待期间可能点开了别的服务器，把失败的这台重新展开，原因才看得到
            expandRow(row);
        }
        return false;
    });
}

function openAccount(serverId, password) {
    return requestJson('/api/users/bind-server', { body: { handle: account.handle, serverId, password } });
}

/** 不能跳到登录页：已有当前账号时，登录页会马上跳回这里 */
async function showOAuth(message) {
    const count = await renderOAuthLinks(byId('oauth-links'));
    byId('oauth-text').textContent = message;
    byId('oauth-hint').textContent = count
        ? '请用注册时的那种方式登录，回来后再选择服务器。'
        : '现在没有可用的第三方登录方式，请稍后刷新页面重试，或联系管理员。';
    showView('oauth');
    byId('oauth-title').focus();
}

/* ---------- 已开通：进入、下载备份、用备份恢复 ---------- */

/** server 是列表接口里的记录；服务器已停用时列表里没有，只剩状态接口给的名称和地址 */
function showMyServer(server) {
    if (!account.serverUrl) {
        showNotice('找不到你的服务器', '它可能已被管理员移除，请联系管理员。');
        return;
    }
    title.textContent = '接着上次的地方';
    byId('my-server-name').textContent = account.serverName;
    if (server) byId('my-server-info').replaceChildren(serverInfo(server));
    enterLink.href = `${account.serverUrl}/login`;
    showView('my-server', '你的账号已经开通，可以直接进入。');
}

downloadButton.addEventListener('click', async () => {
    if (busy) return;
    showMessage(backupMessage, '');
    if (isChatAppBrowser() && !await askConfirm({
        opener: downloadButton,
        heading: '请改用系统浏览器下载',
        text: '在微信和 QQ 里打开的网页可能保存不了文件。请点右上角的菜单，选择用浏览器打开，登录后再下载备份。',
        confirmLabel: '仍然下载',
        cancelLabel: '知道了',
    })) return;

    await runExclusive(downloadButton, '正在下载…', async () => {
        showMessage(backupMessage, '正在生成并下载备份，请不要关闭页面…', { success: true });
        const problem = await downloadBackup();
        showMessage(backupMessage, problem || '备份已下载。', { success: !problem });
    });
});

restoreButton.addEventListener('click', () => {
    if (!busy) backupFileInput.click();
});

backupFileInput.addEventListener('change', async () => {
    const [file] = backupFileInput.files;
    // 清空后，下次选同一个文件也会触发 change
    backupFileInput.value = '';
    if (!file) return;
    showMessage(backupMessage, '');
    const confirmed = await askConfirm({
        opener: restoreButton,
        heading: '用备份覆盖现有数据？',
        text: `服务器上现有的角色卡、聊天记录和设置都会被「${file.name}」里的内容覆盖，无法撤销。`,
        confirmLabel: '覆盖数据',
        danger: true,
    });
    if (!confirmed) return;

    await runExclusive(restoreButton, '正在恢复…', async () => {
        showMessage(backupMessage, '正在上传并恢复备份，请不要关闭页面…', { success: true });
        const body = new FormData();
        body.append('handle', account.handle);
        body.append('serverId', account.serverId);
        body.append('backup', file);
        const { ok, message } = await requestJson('/api/users/backup-apply', { body });
        showMessage(backupMessage, message, { success: ok });
    });
});

/** 下载并保存备份；失败时返回原因 */
async function downloadBackup() {
    let response;
    let blob;
    try {
        response = await fetch('/api/users/backup-download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ handle: account.handle, serverId: account.serverId }),
        });
        blob = await response.blob();
    } catch {
        return '下载中断，请检查网络后重试。';
    }
    if (!response.ok) {
        try {
            return JSON.parse(await blob.text()).message || '下载备份失败，请稍后重试。';
        } catch {
            return '服务器没有正常响应，请稍后重试。';
        }
    }

    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = attachmentName(response.headers.get('content-disposition') ?? '')
        ?? `${account.handle}-backup.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    // 有的浏览器在点击之后才开始读取内容，不能马上释放
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    return '';
}

/** 从 Content-Disposition 里取文件名，没有时返回 undefined */
function attachmentName(disposition) {
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    if (encoded) {
        try {
            return decodeURIComponent(encoded);
        } catch {
            // 编码不对，改用普通的 filename
        }
    }
    const plain = disposition.match(/filename="([^"]+)"|filename=([^;"]+)/i);
    return plain?.[1] ?? plain?.[2]?.trim();
}

/** 微信或 QQ 的内置浏览器。QQ 浏览器（MQQBrowser）是独立的浏览器，不算 */
function isChatAppBrowser() {
    return /MicroMessenger|\bQQ\//i.test(navigator.userAgent);
}

/* ---------- 防重复提交 ---------- */

/**
 * 同一时间只处理一个操作，期间带 data-exclusive 的按钮都不能再用，被点的按钮显示 busyLabel。
 * 用 aria-disabled 而不是 disabled，免得键盘焦点丢失。task 返回 true 表示页面即将跳走，不恢复按钮。
 */
async function runExclusive(button, busyLabel, task) {
    if (busy) return;
    busy = true;
    const label = button.textContent;
    const buttons = document.querySelectorAll('[data-exclusive]');
    for (const item of buttons) item.setAttribute('aria-disabled', 'true');
    button.textContent = busyLabel;

    let leaving = false;
    try {
        leaving = await task() === true;
    } finally {
        if (!leaving) {
            busy = false;
            for (const item of buttons) item.removeAttribute('aria-disabled');
            button.textContent = label;
        }
    }
}

/* ---------- 页面内弹窗 ---------- */

/**
 * 打开弹窗，关闭后焦点回到 opener，返回结果；按 Esc 或取消时是空字符串。
 * 焦点移进弹窗、不跑到背后、Esc 关闭都由 <dialog> 的 showModal 负责。
 */
function openDialog(dialog, opener) {
    return new Promise((resolve) => {
        dialog.returnValue = '';
        dialog.addEventListener('close', () => {
            opener.focus();
            resolve(dialog.returnValue);
        }, { once: true });
        dialog.showModal();
    });
}

/** 让用户确认一次，返回是否确认。焦点先落在取消按钮上，免得误按回车 */
async function askConfirm({ opener, heading, text, confirmLabel, cancelLabel = '取消', danger = false }) {
    byId('confirm-title').textContent = heading;
    byId('confirm-text').textContent = text;
    byId('confirm-cancel').textContent = cancelLabel;
    byId('confirm-ok').textContent = confirmLabel;
    byId('confirm-ok').classList.toggle('button-danger', danger);
    return await openDialog(confirmDialog, opener) === 'ok';
}

/** 让用户设置新密码；取消时返回空字符串 */
async function askNewPassword(server, message, opener) {
    byId('password-text').textContent = `${message}。新密码用来登录「${server.name}」。`;
    const saved = await openDialog(passwordDialog, opener);
    const password = saved ? passwordInput.value.trim() : '';
    for (const input of [passwordInput, confirmInput]) {
        input.value = '';
        setFieldError(input, '');
    }
    showPassword(false);
    return password;
}

byId('password-form').addEventListener('submit', (event) => {
    event.preventDefault();
    // 后端会去掉密码首尾的空格
    const password = passwordInput.value.trim();
    setFieldError(passwordInput, password ? '' : '请输入新密码。');
    setFieldError(confirmInput, password && confirmInput.value.trim() !== password ? '两次输入的密码不一样。' : '');
    if (!focusFirstInvalid(passwordDialog)) passwordDialog.close('ok');
});

byId('password-cancel').addEventListener('click', () => passwordDialog.close(''));
passwordInput.addEventListener('input', () => setFieldError(passwordInput, ''));
confirmInput.addEventListener('input', () => setFieldError(confirmInput, ''));
showPasswordButton.addEventListener('click', () => showPassword(passwordInput.type === 'password'));

function showPassword(visible) {
    passwordInput.type = visible ? 'text' : 'password';
    confirmInput.type = passwordInput.type;
    showPasswordButton.setAttribute('aria-pressed', String(visible));
}
