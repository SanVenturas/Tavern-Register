// 直接测注册 module（不经过 HTTP）的公共装置：临时数据目录、现有的 fake、审计日志收集。
import { beforeEach, afterEach, mock } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRegistration } from '../../src/registration.js';
import { DataStore } from '../../src/dataStore.js';
import { InviteCodeService } from '../../src/inviteCodeService.js';
import { loadConfig } from '../../src/config.js';
import { createFakeClock, createFakeEmailService, createFakeSillyTavern } from './fakes.js';

export const IP = '203.0.113.5';
export const OTHER_IP = '203.0.113.6';

/** 只开启邀请码 */
export const INVITE_ONLY = Object.freeze({ REQUIRE_INVITE_CODE: 'true' });
/** 只开启邮箱验证 */
export const EMAIL_ONLY = Object.freeze({ REQUIRE_EMAIL_VERIFICATION: 'true' });

/**
 * 在测试文件顶层调用一次：注册 beforeEach / afterEach，返回 setup 和本测试收集到的审计日志。
 * 每次 setup 用一个新的临时数据目录，测试结束时删除。
 * 审计日志（console.info）收集进 auditLines 供断言，console.error（例如开号失败的日志）静默；
 * 两者都不混进 node --test 的 stdout 结果通道。
 */
export function useRegistrationModule() {
    /** 本测试里输出的审计日志；每个测试开始时清空，引用不变 */
    const auditLines = [];
    const dataDirs = [];

    beforeEach(() => {
        auditLines.length = 0;
        mock.method(console, 'info', (line) => auditLines.push(line));
        mock.method(console, 'error', () => {});
    });

    afterEach(() => {
        mock.restoreAll();
        for (const dir of dataDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    /**
     * 用新临时目录里的数据存储和现有的 fake 组装一个注册 module。
     * @param {object} [options]
     * @param {object} [options.env] 额外的配置项（例如 INVITE_ONLY）
     * @param {object[]} [options.servers] 预先放进去的服务器，每项是 addServer 的覆盖字段；默认一台开放注册的服务器
     */
    function setup({ env = {}, servers = [{}] } = {}) {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-registration-'));
        dataDirs.push(dataDir);
        const config = loadConfig({
            ADMIN_PANEL_PASSWORD: 'test-admin-password',
            SESSION_SECRET: 'test-session-secret',
            DATA_DIR: dataDir,
            ...env,
        });
        const clock = createFakeClock();
        const dataStore = new DataStore(dataDir, clock);
        const inviteCodeService = new InviteCodeService(dataStore);
        const emailService = createFakeEmailService();
        const sillyTavern = createFakeSillyTavern();
        const createdServers = servers.map(server => addServer(dataStore, server));
        const registration = createRegistration({
            dataStore,
            inviteCodeService,
            emailService,
            createSillyTavernClient: sillyTavern.factory,
            clock,
            config,
        });
        return {
            registration,
            dataStore,
            inviteCodeService,
            emailService,
            sillyTavern,
            clock,
            config,
            dataDir,
            servers: createdServers,
        };
    }

    return { setup, auditLines };
}

/**
 * 往数据存储里加一台服务器，返回服务器记录。
 * updates：除地址外要覆盖的字段（例如 registrationPaused、isActive）
 */
export function addServer(dataStore, { url = 'http://sillytavern.test:8000', ...updates } = {}) {
    const { id } = dataStore.addServer({ name: 'Test Server', url, admin_username: 'st-admin', admin_password: 'st-admin-password' });
    return dataStore.updateServer(id, updates);
}

/** 生成一个邀请码（默认只能用 1 次），返回码本身 */
export function createInviteCode(inviteCodeService, options = {}) {
    const [{ code }] = inviteCodeService.createInviteCodes({ count: 1, maxUses: 1, ...options });
    return code;
}

/** 邀请码的已用次数 */
export function usedCountOf(dataStore, code) {
    return dataStore.getInviteCodes().find(c => c.code === code).usedCount;
}
