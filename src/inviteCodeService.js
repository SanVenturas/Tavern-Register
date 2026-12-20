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
     * 验证邀请码（仅查询，不扣次数）
     */
    validate(code) {
        return this.dataStore.validateInviteCode(code);
    }

    /**
     * 原子地重新检查并扣减一次邀请码。只应在注册真正成功（本地建档成功）后调用。
     */
    consume(code, usedBy) {
        return this.dataStore.consumeInviteCode(code, usedBy);
    }
}

