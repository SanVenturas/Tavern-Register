import crypto from 'node:crypto';

/**
 * 邀请码服务
 */
export class InviteCodeService {
    /**
     * @param {import('./dataStore.js').DataStore} dataStore
     */
    constructor(dataStore) {
        this.dataStore = dataStore;
    }

    /**
     * 生成邀请码
     * @param {number} length - 邀请码长度
     * @returns {string}
     */
    generateCode(length = 8) {
        // 使用数字和大写字母，排除容易混淆的字符（0, O, I, 1）
        const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
        let code = '';
        for (let i = 0; i < length; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        return code;
    }

    /**
     * 创建邀请码
     * @param {Object} options
     * @param {number} options.count - 生成数量
     * @param {number} options.maxUses - 最大使用次数
     * @param {Date} options.expiresAt - 过期时间
     * @param {string} options.createdBy - 创建者
     * @returns {Array}
     */
    createInviteCodes({ count = 1, maxUses = 1, expiresAt = null, createdBy = 'admin' }) {
        const codes = [];
        for (let i = 0; i < count; i++) {
            let code;
            let attempts = 0;
            // 确保生成的代码唯一
            do {
                code = this.generateCode();
                attempts++;
                if (attempts > 100) {
                    throw new Error('无法生成唯一的邀请码');
                }
            } while (this.dataStore.getInviteCodes().some(c => c.code === code));

            const inviteCode = this.dataStore.addInviteCode(code, createdBy, maxUses, expiresAt);
            codes.push(inviteCode);
        }
        return codes;
    }

    /**
     * 验证邀请码（仅查询）
     */
    validate(code) {
        return this.dataStore.validateInviteCode(code);
    }

    /**
     * 原子地验证并消耗邀请码
     */
    validateAndUse(code, usedBy) {
        return this.dataStore.validateAndUseInviteCode(code, usedBy);
    }

    /**
     * 使用邀请码（保留向后兼容）
     */
    use(code, usedBy) {
        return this.dataStore.useInviteCode(code, usedBy);
    }
}

