/**
 * 会话 module：包住一个请求的 session 对象，对外只提供具名操作。
 * 所有 session 键名、清理逻辑和归属检查都只在这里出现，路由不直接读写 session。
 * 用词见 GLOSSARY.md。
 */

/** session 上的键名 */
const ACCOUNT_KEY = 'accountHandle';
const PASSWORD_KEY = 'stashedPassword';
const HANDSHAKE_KEY = 'oauthHandshake';
const CREDENTIALS_SUBMISSION_KEY = 'credentialsSubmission';

/**
 * @param {object} session express-session 的 req.session（测试里可以是普通对象）
 */
export function createAccountSession(session) {
    return {
        /** 当前账号的用户名；没有时返回 null。账号是待选服还是已开通，看账号记录本身 */
        currentAccount() {
            return session[ACCOUNT_KEY] ?? null;
        },

        /** 把会话切换到这个账号（登录、建档、第三方身份进入都走这里） */
        switchAccount(handle) {
            session[ACCOUNT_KEY] = handle;
        },

        /**
         * 选服需要明文密码：只暂存在服务端会话里，不写进数据文件。
         * 记下所属账号，避免同一浏览器换了账号后把别人的密码用于选服。
         * showOnSelectServer：系统生成的密码没能在响应里交给用户（例如 OAuth 回调是重定向），
         * 由选服页第一次查询用户状态时展示一次。
         */
        stashPassword(handle, password, { showOnSelectServer = false } = {}) {
            session[PASSWORD_KEY] = { handle, password, showOnSelectServer };
        },

        /** 取出暂存给当前账号的明文密码；没有、或者属于别的账号时返回 null */
        stashedPassword() {
            return ownStash()?.password ?? null;
        },

        /** 取出当前账号待在选服页展示的密码并标记为已展示；只有第一次调用能拿到 */
        takePasswordToShow() {
            const stash = ownStash();
            if (!stash?.showOnSelectServer) {
                return undefined;
            }
            stash.showOnSelectServer = false;
            return stash.password;
        },

        /** 清除暂存的明文密码（选服成功后不再需要） */
        clearStashedPassword() {
            delete session[PASSWORD_KEY];
        },

        /** 开始第三方登录握手：记下 state、提供商，以及回调时要用的基础地址 */
        startOAuthHandshake({ state, provider, baseUrl }) {
            session[HANDSHAKE_KEY] = { state, provider, baseUrl };
        },

        /**
         * 校验回调带回的 state 并消费握手：对得上时返回 { provider, baseUrl }，否则返回 null。
         * 无论成败握手都作废，一个 state 只能用一次。
         */
        consumeOAuthHandshake(state) {
            const handshake = session[HANDSHAKE_KEY];
            delete session[HANDSHAKE_KEY];
            if (!handshake?.state || handshake.state !== state) {
                return null;
            }
            return { provider: handshake.provider, baseUrl: handshake.baseUrl };
        },

        /**
         * 暂存补交凭证需要的第三方身份数据，等用户在补交凭证页提交注册凭证时再建档。
         * @param {{ username: string, displayName: string, provider: string, oauthId: string, ip: string }} data
         */
        stashCredentialsSubmission(data) {
            session[CREDENTIALS_SUBMISSION_KEY] = data;
        },

        /**
         * 取出暂存的补交凭证数据，没有时返回 null。取出不会清掉它，用户可以改了凭证再提交。
         * 升级前暂存的数据没有提供商用户 ID，凑不成第三方身份，视为已失效并丢掉。
         */
        credentialsSubmission() {
            const data = session[CREDENTIALS_SUBMISSION_KEY];
            if (data && !data.oauthId) {
                delete session[CREDENTIALS_SUBMISSION_KEY];
                return null;
            }
            return data ?? null;
        },

        /** 清理第三方登录的全部临时状态：握手和补交凭证数据 */
        clearOAuthState() {
            delete session[HANDSHAKE_KEY];
            delete session[CREDENTIALS_SUBMISSION_KEY];
        },
    };

    function ownStash() {
        const stash = session[PASSWORD_KEY];
        const current = session[ACCOUNT_KEY];
        return stash && current && stash.handle === current ? stash : null;
    }
}
