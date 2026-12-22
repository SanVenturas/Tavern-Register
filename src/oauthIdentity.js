import { normalizeHandle } from './sillyTavernClient.js';

const OAUTH_METHOD_PREFIX = 'oauth:';

/** 界面上显示的第三方提供商名称 */
export const OAUTH_PROVIDER_NAMES = {
    github: 'GitHub',
    discord: 'Discord',
    linuxdo: 'Linux.do',
};

/**
 * 账号记录里标识"通过某个第三方提供商注册"的字段。
 * @param {string} provider
 * @param {string} oauthId 提供商用户 ID
 */
export function oauthFields(provider, oauthId) {
    return { registrationMethod: `${OAUTH_METHOD_PREFIX}${provider}`, oauthProvider: provider, oauthId };
}

/**
 * 用户是通过哪个第三方提供商注册的；不是 OAuth 用户时返回 null。
 * 按 registrationMethod 判断，旧数据里没有 oauthProvider 字段的 OAuth 用户也能识别。
 * @returns {string | null}
 */
export function oauthProviderOf(user) {
    const method = String(user?.registrationMethod ?? '');
    return method.startsWith(OAUTH_METHOD_PREFIX) ? method.slice(OAUTH_METHOD_PREFIX.length) : null;
}

/** 是否为通过第三方登录注册的用户 */
export function isOAuthUser(user) {
    return oauthProviderOf(user) !== null;
}

/**
 * 查找绑定了该第三方身份的用户，必要时把旧数据里的同名用户关联上（会写数据文件）。
 * 按第三方身份（提供商 + 提供商用户 ID）找账号，不按用户名。
 *
 * - 已绑定该身份的用户：直接返回。
 * - 旧数据（没有 oauthId 的 OAuth 用户）：只有注册方式是同一提供商、且规范化后的用户名一致时，
 *   才补写 oauthId 并返回该用户。
 * - 其余情况按新用户处理：用户名从第三方用户名生成，被占用（不论被谁占用）就追加短后缀直到不冲突。
 *
 * @param {import('./dataStore.js').DataStore} dataStore
 * @param {{ provider: string, oauthId: string, username?: string }} identity
 * @returns {{ user: object } | { newHandle: string }}
 */
export function findOrLinkOAuthUser(dataStore, { provider, oauthId, username }) {
    const id = String(oauthId ?? '').trim();
    if (!id || id === 'undefined' || id === 'null') {
        throw new Error('无法获取第三方账号的用户 ID');
    }

    const linked = dataStore.getUserByOAuthIdentity(provider, id);
    if (linked) {
        return { user: linked };
    }

    const baseHandle = normalizeHandle(username || id);

    const legacy = dataStore.getUserByHandle(baseHandle);
    if (legacy && !legacy.oauthId && oauthProviderOf(legacy) === provider) {
        return { user: dataStore.updateUser(legacy.handle, oauthFields(provider, id)) };
    }

    return { newHandle: availableHandle(dataStore, baseHandle) };
}

/**
 * 从 baseHandle 开始找一个本地未被占用的用户名，必要时追加数字后缀（-2、-3……）。
 * 后缀只含数字和连字符，规范化后保持不变。
 */
function availableHandle(dataStore, baseHandle) {
    if (!dataStore.getUserByHandle(baseHandle)) {
        return baseHandle;
    }
    for (let n = 2; ; n++) {
        const candidate = `${baseHandle}-${n}`;
        if (!dataStore.getUserByHandle(candidate)) {
            return candidate;
        }
    }
}
