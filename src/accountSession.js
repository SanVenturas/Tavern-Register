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
const REAUTHENTICATE_KEY = 'reauthenticate';

/**
 * 重新读取会话，换掉 req.accountSession。请求中途等待过外部服务、之后还要改会话时，先调用它：
 * express-session 会把请求开始时读到的整个会话存回去，不重新读取的话，期间的退出和换账号都会被撤销。
 * 会话期间已被销毁（后台退出）时，换成一个不会保存的空会话。
 * @returns {Promise<boolean>} 期间是否退出了：会话已被销毁，或者原来有当前账号、现在没有了
 */
export function refreshAccountSession(req) {
    const hadAccount = req.accountSession.currentAccount() !== null;
    return new Promise((resolve) => {
        req.session.reload((error) => {
            // req.session 为空时，express-session 不保存会话，也不下发 Cookie
            if (error) req.session = null;
            req.accountSession = createAccountSession(req.session ?? {});
            resolve(!req.session || (hadAccount && req.accountSession.currentAccount() === null));
        });
    });
}

/**
 * @param {object} session express-session 的 req.session（测试里可以是普通对象）
 */
export function createAccountSession(session) {
    return {
        /** 当前账号的用户名；没有时返回 null。账号是待选服还是已开通，看账号记录本身 */
        currentAccount() {
            return session[ACCOUNT_KEY] ?? null;
        },

        /**
         * 请求是不是为当前账号发的：页面要带上它显示的用户名。
         * 用户在另一个标签页换了账号后，原来的页面还停在上一个账号，不核对就会操作到别人的账号。
         */
        isCurrentAccount(handle) {
            return Boolean(handle) && handle === session[ACCOUNT_KEY];
        },

        /** 把会话切换到这个账号（登录、建档、第三方身份进入都走这里） */
        switchAccount(handle) {
            session[ACCOUNT_KEY] = handle;
            delete session[REAUTHENTICATE_KEY];
        },

        /** 退出登录：清掉用户自己的全部状态。后台登录也在同一个会话里，不受影响 */
        logout() {
            // 没有当前账号时不记，免得给没登录过的访客也建会话
            if (session[ACCOUNT_KEY]) {
                session[REAUTHENTICATE_KEY] = true;
            }
            delete session[ACCOUNT_KEY];
            delete session[PASSWORD_KEY];
            this.clearOAuthState();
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

        /** 清除暂存给这个账号的明文密码（选服成功后不再需要）；暂存的属于别的账号时不动 */
        clearStashedPassword(handle) {
            if (session[PASSWORD_KEY]?.handle === handle) {
                delete session[PASSWORD_KEY];
            }
        },

        /** 是否退出后还没有重新登录：这期间发起第三方登录，要让提供商重新确认身份 */
        needsReauthentication() {
            return Boolean(session[REAUTHENTICATE_KEY]);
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

        /** 重新读取会话后调用：再次作废这次握手，并丢掉之前的补交凭证数据。期间新开始的握手不动 */
        discardOAuthHandshake(state) {
            if (session[HANDSHAKE_KEY]?.state === state) {
                delete session[HANDSHAKE_KEY];
            }
            delete session[CREDENTIALS_SUBMISSION_KEY];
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
