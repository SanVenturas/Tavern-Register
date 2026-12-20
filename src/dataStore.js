import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { systemClock } from './clock.js';
import { hashPassword, isPasswordHash } from './passwords.js';

/**
 * 读取 JSON 文件
 */
function readJsonFile(filePath, defaultValue = []) {
    try {
        if (!fs.existsSync(filePath)) {
            return defaultValue;
        }
        const content = fs.readFileSync(filePath, 'utf-8');
        return JSON.parse(content);
    } catch (error) {
        console.error(`读取文件失败 ${filePath}:`, error);
        return defaultValue;
    }
}

/**
 * 写入 JSON 文件：先写同目录下的临时文件再重命名，避免进程中途退出时留下半截的文件。
 * 写入失败时抛出错误，调用方不会误以为数据已保存。
 */
function writeJsonFile(filePath, data) {
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf-8');
        fs.renameSync(tempPath, filePath);
    } catch (error) {
        fs.rmSync(tempPath, { force: true });
        console.error(`写入文件失败 ${filePath}:`, error);
        throw error;
    }
}

/** 比较用的 IP：去掉 IPv4 映射前缀，空值视为 unknown */
function normalizeStoredIp(ip) {
    const value = String(ip ?? '').trim();
    if (!value) {
        return 'unknown';
    }
    return value.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');
}

/**
 * 下一个记录 id：现有最大 id + 1，删除记录后也不会产生重复 id。
 */
function nextId(records) {
    return records.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1;
}

/**
 * 基于 JSON 文件的数据存储。
 * 所有写操作都是同步的，并且在一次调用里完成"读-改-写"：Node 是单线程的，
 * 同步的读-改-写天然不会与其他请求交错，调用返回后立刻能读到结果。
 */
export class DataStore {
    /**
     * @param {string} dataDir 数据目录，不存在时自动创建
     * @param {{ now: () => number }} [clock] 时间来源，用于过期判断
     */
    constructor(dataDir, clock = systemClock) {
        this.dataDir = dataDir;
        this.clock = clock;
        this.usersFile = path.join(dataDir, 'users.json');
        this.inviteCodesFile = path.join(dataDir, 'invite-codes.json');
        this.serversFile = path.join(dataDir, 'servers.json');
        fs.mkdirSync(dataDir, { recursive: true });
    }

    nowIso() {
        return new Date(this.clock.now()).toISOString();
    }

    /**
     * 记录注册用户
     */
    recordUser(userInfo) {
        const users = readJsonFile(this.usersFile, []);
        const record = {
            ...userInfo,
            registeredAt: this.nowIso(),
            id: nextId(users),
            registrationStatus: userInfo.registrationStatus || 'pending_selection',
            serverId: userInfo.serverId || null,
        };
        users.push(record);
        writeJsonFile(this.usersFile, users);
        return record;
    }

    /**
     * 更新用户状态
     */
    updateUser(handle, updates) {
        const users = readJsonFile(this.usersFile, []);
        const userIndex = users.findIndex(u => u.handle === handle);
        if (userIndex === -1) return null;

        users[userIndex] = { ...users[userIndex], ...updates };
        writeJsonFile(this.usersFile, users);
        return users[userIndex];
    }

    /**
     * 一次性迁移：把旧版本数据文件里以明文保存的密码改存成哈希。
     * 没有明文密码时不写文件。
     * @returns {number} 迁移的用户数
     */
    hashPlaintextPasswords() {
        const users = readJsonFile(this.usersFile, []);
        let migrated = 0;
        for (const user of users) {
            if (typeof user.password === 'string' && user.password && !isPasswordHash(user.password)) {
                user.password = hashPassword(user.password);
                migrated += 1;
            }
        }
        if (migrated) {
            writeJsonFile(this.usersFile, users);
        }
        return migrated;
    }

    /**
     * 删除用户
     */
    deleteUser(handle) {
        const users = readJsonFile(this.usersFile, []);
        const filtered = users.filter(u => u.handle !== handle);
        writeJsonFile(this.usersFile, filtered);
        return filtered.length < users.length;
    }

    /**
     * 按记录 id 删除一条用户记录（用于撤销刚建的档，不会误删同名的其他记录）
     */
    deleteUserById(id) {
        const users = readJsonFile(this.usersFile, []);
        const filtered = users.filter(u => u.id !== id);
        writeJsonFile(this.usersFile, filtered);
        return filtered.length < users.length;
    }

    /**
     * 获取所有注册用户
     */
    getUsers() {
        return readJsonFile(this.usersFile, []);
    }

    /**
     * 根据用户名获取用户
     */
    getUserByHandle(handle) {
        const users = readJsonFile(this.usersFile, []);
        return users.find(u => u.handle === handle);
    }

    /**
     * 根据"OAuth 提供商 + 提供商用户 ID"获取用户
     */
    getUserByOAuthIdentity(provider, oauthId) {
        if (!provider || !oauthId) return null;
        const users = readJsonFile(this.usersFile, []);
        return users.find(u => u.oauthProvider === provider && u.oauthId != null && String(u.oauthId) === String(oauthId)) || null;
    }

    /**
     * 根据邮箱获取用户
     */
    getUserByEmail(email) {
        if (!email) return null;
        const normalizedEmail = email.toLowerCase().trim();
        const users = readJsonFile(this.usersFile, []);
        return users.find(u => u.email && u.email.toLowerCase().trim() === normalizedEmail);
    }

    /**
     * 检查该 IP 是否已注册过账号（包括还没选服的账号），用于"每个 IP 只能注册一次"。
     * 只豁免本机地址（127.0.0.1、::1，方便本地调试）。无法识别的 IP（unknown）不豁免，
     * 所有 unknown 共用一个名额，伪造无效的转发头无法绕过限制。
     * 旧数据里以 ::ffff: 开头的 IPv4 映射地址按 IPv4 比较。
     */
    hasIpRegistered(ip) {
        const key = normalizeStoredIp(ip);
        if (key === '127.0.0.1' || key === '::1') {
            return false;
        }
        const users = readJsonFile(this.usersFile, []);
        return users.some(u => u.ip != null && normalizeStoredIp(u.ip) === key);
    }

    /**
     * 检查邮箱是否已被使用
     */
    isEmailUsed(email) {
        const user = this.getUserByEmail(email);
        return !!user;
    }

    /**
     * 添加服务器
     */
    addServer(serverInfo) {
        const servers = readJsonFile(this.serversFile, []);
        const newServer = {
            id: nextId(servers),
            name: serverInfo.name,
            url: serverInfo.url,
            admin_username: serverInfo.admin_username,
            admin_password: serverInfo.admin_password,
            localDataRoot: serverInfo.localDataRoot || '',
            storageLimitValue: serverInfo.storageLimitValue ?? null,
            storageLimitUnit: serverInfo.storageLimitUnit || 'mb',
            storageLimitBytes: serverInfo.storageLimitBytes ?? null,
            storageCheckIntervalMinutes: serverInfo.storageCheckIntervalMinutes ?? 5,
            description: serverInfo.description || '',
            provider: serverInfo.provider || '',
            maintainer: serverInfo.maintainer || '',
            contact: serverInfo.contact || '',
            announcement: serverInfo.announcement || '',
            createdAt: this.nowIso(),
            isActive: true,
            registrationPaused: false,
        };
        servers.push(newServer);
        writeJsonFile(this.serversFile, servers);
        return newServer;
    }

    /**
     * 获取所有服务器
     */
    getServers() {
        const servers = readJsonFile(this.serversFile, []);
        // 兼容旧数据：为没有 registrationPaused 字段的服务器设置默认值
        return servers.map(s => ({
            ...s,
            registrationPaused: s.registrationPaused === true,
            localDataRoot: s.localDataRoot || '',
            storageLimitValue: s.storageLimitValue ?? null,
            storageLimitUnit: s.storageLimitUnit || 'mb',
            storageLimitBytes: s.storageLimitBytes ?? null,
            storageCheckIntervalMinutes: s.storageCheckIntervalMinutes ?? 5,
        }));
    }

    /**
     * 获取可用服务器
     */
    getActiveServers() {
        const servers = readJsonFile(this.serversFile, []);
        // 兼容旧数据：为没有 registrationPaused 字段的服务器设置默认值
        return servers.filter(s => s.isActive).map(s => ({
            ...s,
            registrationPaused: s.registrationPaused === true,
        }));
    }

    /**
     * 根据 ID 获取服务器
     */
    getServerById(id) {
        const servers = readJsonFile(this.serversFile, []);
        const targetId = Number(id);
        const server = servers.find(s => Number(s.id) === targetId);
        // 兼容旧数据：为没有 registrationPaused 字段的服务器设置默认值
        return server ? {
            ...server,
            registrationPaused: server.registrationPaused === true,
            localDataRoot: server.localDataRoot || '',
            storageLimitValue: server.storageLimitValue ?? null,
            storageLimitUnit: server.storageLimitUnit || 'mb',
            storageLimitBytes: server.storageLimitBytes ?? null,
            storageCheckIntervalMinutes: server.storageCheckIntervalMinutes ?? 5,
        } : null;
    }

    /**
     * 更新服务器
     */
    updateServer(id, updates) {
        const servers = readJsonFile(this.serversFile, []);
        const targetId = Number(id);
        const index = servers.findIndex(s => Number(s.id) === targetId);
        if (index === -1) return null;

        servers[index] = { ...servers[index], ...updates };
        writeJsonFile(this.serversFile, servers);
        return servers[index];
    }

    /**
     * 删除服务器
     */
    deleteServer(id) {
        const servers = readJsonFile(this.serversFile, []);
        const targetId = Number(id);
        const filtered = servers.filter(s => Number(s.id) !== targetId);
        writeJsonFile(this.serversFile, filtered);
        return filtered.length < servers.length;
    }

    /**
     * 添加邀请码
     */
    addInviteCode(code, createdBy = 'admin', maxUses = 1, expiresAt = null) {
        const codes = readJsonFile(this.inviteCodesFile, []);
        const inviteCode = {
            code,
            createdBy,
            createdAt: this.nowIso(),
            maxUses,
            usedCount: 0,
            expiresAt,
            isActive: true,
        };
        codes.push(inviteCode);
        writeJsonFile(this.inviteCodesFile, codes);
        return inviteCode;
    }

    /**
     * 检查邀请码此刻能否使用。不存在、已用完、已停用、已过期分别给出对应的错误。
     * 用完的码会被自动停用，所以先判断"已用完"，再判断"已停用"。
     */
    checkInviteCode(inviteCode) {
        if (!inviteCode) {
            return { valid: false, reason: 'not_found', message: '邀请码不存在' };
        }
        if (inviteCode.usedCount >= inviteCode.maxUses) {
            return { valid: false, reason: 'used_up', message: '邀请码已用完' };
        }
        if (!inviteCode.isActive) {
            return { valid: false, reason: 'disabled', message: '邀请码已停用' };
        }
        if (inviteCode.expiresAt && new Date(inviteCode.expiresAt).getTime() < this.clock.now()) {
            return { valid: false, reason: 'expired', message: '邀请码已过期' };
        }
        return { valid: true, inviteCode };
    }

    /**
     * 验证邀请码（仅查询，不修改）
     */
    validateInviteCode(code) {
        const codes = readJsonFile(this.inviteCodesFile, []);
        return this.checkInviteCode(codes.find(c => c.code === code));
    }

    /**
     * 原子地扣减一次邀请码：在同一次同步的读-改-写里重新检查并扣减，
     * 此刻已不可用（例如被并发请求用完）时不做任何修改并返回原因。
     */
    consumeInviteCode(code, usedBy) {
        const codes = readJsonFile(this.inviteCodesFile, []);
        const inviteCode = codes.find(c => c.code === code);
        const check = this.checkInviteCode(inviteCode);
        if (!check.valid) {
            return check;
        }

        inviteCode.usedCount += 1;
        if (!inviteCode.usedBy) {
            inviteCode.usedBy = [];
        }
        inviteCode.usedBy.push({
            handle: usedBy,
            usedAt: this.nowIso(),
        });

        if (inviteCode.usedCount >= inviteCode.maxUses) {
            inviteCode.isActive = false;
        }

        writeJsonFile(this.inviteCodesFile, codes);
        return { valid: true, inviteCode };
    }

    /**
     * 获取所有邀请码
     */
    getInviteCodes() {
        return readJsonFile(this.inviteCodesFile, []);
    }

    /**
     * 删除邀请码
     */
    deleteInviteCode(code) {
        const codes = readJsonFile(this.inviteCodesFile, []);
        const filtered = codes.filter(c => c.code !== code);
        writeJsonFile(this.inviteCodesFile, filtered);
        return filtered.length < codes.length;
    }

    /**
     * 禁用/启用邀请码
     */
    toggleInviteCode(code, isActive) {
        const codes = readJsonFile(this.inviteCodesFile, []);
        const inviteCode = codes.find(c => c.code === code);
        if (inviteCode) {
            inviteCode.isActive = isActive;
            writeJsonFile(this.inviteCodesFile, codes);
            return true;
        }
        return false;
    }
}
