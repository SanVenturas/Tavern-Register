import { normalizeHandle } from './sillyTavernClient.js';

/**
 * OAuth 身份解析：按"提供商 + 提供商用户 ID"认人，不按用户名。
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
export function resolveOAuthIdentity(dataStore, { provider, oauthId, username }) {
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
    if (legacy && !legacy.oauthId && legacy.registrationMethod === `oauth:${provider}`) {
        return { user: dataStore.updateUser(legacy.handle, { oauthProvider: provider, oauthId: id }) };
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
