import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

import { addServer, startTestApp } from './helpers/harness.js';

let app;
let dataRoot;

beforeEach(async () => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-register-st-data-'));
});

afterEach(async () => {
    await app?.close();
    app = undefined;
    fs.rmSync(dataRoot, { recursive: true, force: true });
});

/** 启动应用，注册 alice 并绑定到本体数据目录为 dataRoot 的服务器，返回 alice 的会话 */
async function setupAlice(env = {}) {
    app = await startTestApp({ env });
    const server = await addServer(app, { localDataRoot: dataRoot });
    const alice = app.newSession();
    const register = await alice.post('/register', { handle: 'alice', name: 'Alice', password: 'alice-password' });
    assert.equal(register.status, 201, register.text);
    const bind = await alice.post('/api/users/bind-server', { handle: 'alice', serverId: server.id });
    assert.equal(bind.status, 200, bind.text);
    return alice;
}

/** 在本体数据目录下写入一组文件：{ 'alice/a.txt': 'x' } */
function writeTree(files) {
    for (const [relative, content] of Object.entries(files)) {
        const target = path.join(dataRoot, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
}

/** 读出某个目录下的全部文件：{ 'a.txt': 'x', 'chats/b.json': 'y' } */
function readTree(dir) {
    const result = {};
    if (!fs.existsSync(dir)) {
        return result;
    }
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) {
            const full = path.join(entry.parentPath, entry.name);
            result[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
        }
    }
    return result;
}

function buildZip(files) {
    const zip = new AdmZip();
    for (const [name, content] of Object.entries(files)) {
        zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content));
        // addFile 会清洗掉 "../"；攻击者构造的 zip 不会，所以把原始名字写回去
        zip.getEntries().at(-1).entryName = name;
    }
    return zip.toBuffer();
}

/**
 * 改写 zip 里所有条目声明的解压后大小（本地文件头和中央目录各一处），模拟谎报大小的 zip 炸弹。
 */
function withDeclaredSize(buffer, size) {
    const patched = Buffer.from(buffer);
    for (let i = 0; i + 4 <= patched.length; i++) {
        const signature = patched.readUInt32LE(i);
        if (signature === 0x04034b50) {
            patched.writeUInt32LE(size, i + 22);
        } else if (signature === 0x02014b50) {
            patched.writeUInt32LE(size, i + 24);
        }
    }
    return patched;
}

/** 生成一个 zip：第一个条目正常，第二个条目的数据被篡改（CRC 校验失败） */
function buildZipWithCorruptSecondEntry() {
    const zip = new AdmZip();
    zip.addFile('good.txt', Buffer.from('good content'));
    zip.addFile('bad.txt', Buffer.from('BAD-CONTENT-MARKER'));
    for (const entry of zip.getEntries()) {
        entry.header.method = 0; // STORED：内容原样存放，便于定位并篡改
    }
    const buffer = zip.toBuffer();
    const offset = buffer.indexOf('BAD-CONTENT-MARKER');
    assert.ok(offset > 0);
    buffer[offset] = 'X'.charCodeAt(0);
    return buffer;
}

function uploadBackup(session, buffer, { handle = 'alice' } = {}) {
    const form = new FormData();
    if (handle) form.append('handle', handle);
    form.append('backup', new Blob([buffer], { type: 'application/zip' }), 'backup.zip');
    return session.postForm('/api/users/backup-apply', form);
}

test('正常备份恢复后，用户目录就是备份内容', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old', 'alice/chats/old.json': '{}' });

    const res = await uploadBackup(alice, buildZip({
        'settings.json': '{"theme":"dark"}',
        'chats/new.json': '[1,2]',
    }));

    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.success, true);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), {
        'settings.json': '{"theme":"dark"}',
        'chats/new.json': '[1,2]',
    });
});

test('坏 zip 返回错误，原文件都还在', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old', 'alice/chats/old.json': '{}' });

    const res = await uploadBackup(alice, Buffer.from('this is definitely not a zip file'));

    assert.equal(res.status, 400, res.text);
    assert.equal(res.data.success, false);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), {
        'old.txt': 'old',
        'chats/old.json': '{}',
    });
});

test('带 ../<相邻用户目录>/x 的 zip 被拒绝，相邻用户的目录没有变化', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old', 'bob/settings.json': 'bob-settings' });

    const res = await uploadBackup(alice, buildZip({
        'settings.json': 'alice-new',
        '../bob/x': 'pwned',
    }));

    assert.equal(res.status, 400, res.text);
    assert.equal(res.data.success, false);
    assert.deepEqual(readTree(path.join(dataRoot, 'bob')), { 'settings.json': 'bob-settings' });
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
});

test('前缀相同的相邻目录（../alice-evil/x）同样被拒绝', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old' });

    const res = await uploadBackup(alice, buildZip({ '../alice-evil/x': 'pwned' }));

    assert.equal(res.status, 400, res.text);
    assert.equal(fs.existsSync(path.join(dataRoot, 'alice-evil')), false);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
});

test('条目数超过上限的 zip 被拒绝，原数据不变', async () => {
    const alice = await setupAlice({ BACKUP_MAX_ENTRIES: '3' });
    writeTree({ 'alice/old.txt': 'old' });

    const res = await uploadBackup(alice, buildZip({ a: '1', b: '2', c: '3', d: '4' }));

    assert.equal(res.status, 400, res.text);
    assert.match(res.data.message, /条目/);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
});

test('解压后总大小超过上限的 zip 被拒绝，原数据不变', async () => {
    const alice = await setupAlice({ BACKUP_MAX_UNCOMPRESSED_MB: '1' });
    writeTree({ 'alice/old.txt': 'old' });

    // 2 MB 的 0 压缩后只有几 KB：上限必须按解压后的大小算
    const res = await uploadBackup(alice, buildZip({ 'big.bin': Buffer.alloc(2 * 1024 * 1024) }));

    assert.equal(res.status, 400, res.text);
    assert.match(res.data.message, /大小/);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
});

test('上限以内的 zip 照常恢复', async () => {
    const alice = await setupAlice({ BACKUP_MAX_ENTRIES: '3', BACKUP_MAX_UNCOMPRESSED_MB: '1' });

    const res = await uploadBackup(alice, buildZip({ a: '1', b: '2', c: Buffer.alloc(1000) }));

    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(readTree(path.join(dataRoot, 'alice'))).sort(), ['a', 'b', 'c']);
});

test('解压中途出错时返回错误，原数据不动', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old' });

    const res = await uploadBackup(alice, buildZipWithCorruptSecondEntry());

    assert.equal(res.status, 400, res.text);
    assert.equal(res.data.success, false);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
});

for (const declared of [10, 0]) {
    test(`谎报解压后大小（声明 ${declared} 字节）的 zip 炸弹被拒绝，原数据不变`, async () => {
        const alice = await setupAlice({ BACKUP_MAX_UNCOMPRESSED_MB: '1' });
        writeTree({ 'alice/old.txt': 'old' });

        const bomb = withDeclaredSize(buildZip({ 'bomb.bin': Buffer.alloc(2 * 1024 * 1024) }), declared);
        const res = await uploadBackup(alice, bomb);

        assert.equal(res.status, 400, res.text);
        assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
    });
}

test('上传超过大小上限时返回明确的错误，原数据不变', async () => {
    const alice = await setupAlice({ BACKUP_MAX_UPLOAD_MB: '1' });
    writeTree({ 'alice/old.txt': 'old' });

    // 随机数据几乎不可压缩，zip 本身就超过 1 MB
    const res = await uploadBackup(alice, buildZip({ 'random.bin': crypto.randomBytes(2 * 1024 * 1024) }));

    assert.equal(res.status, 413, res.text);
    assert.equal(res.data.success, false);
    assert.match(res.data.message, /1 MB/);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
});

test('处理结束后不残留临时目录和上传文件', async () => {
    const alice = await setupAlice({ BACKUP_MAX_UPLOAD_MB: '1', BACKUP_MAX_ENTRIES: '3' });
    writeTree({ 'alice/old.txt': 'old', 'bob/settings.json': 'bob' });

    const attempts = [
        buildZip({ 'settings.json': 'ok' }),
        Buffer.from('not a zip'),
        buildZip({ '../bob/x': 'pwned' }),
        buildZip({ a: '1', b: '2', c: '3', d: '4' }),
        buildZipWithCorruptSecondEntry(),
        buildZip({ 'random.bin': crypto.randomBytes(2 * 1024 * 1024) }),
    ];
    for (const zip of attempts) {
        await uploadBackup(alice, zip);
    }

    assert.deepEqual(fs.readdirSync(dataRoot).sort(), ['alice', 'bob']);
    assert.deepEqual(fs.readdirSync(app.config.backupUploadDir), []);
});

test('恢复备份时带的用户名不是当前账号，或者没有带，都会被拒绝，用户目录不变', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old' });

    for (const handle of ['bob', null]) {
        const res = await uploadBackup(alice, buildZip({ 'settings.json': 'x' }), { handle });
        assert.equal(res.status, 409, res.text);
    }

    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'old.txt': 'old' });
    assert.deepEqual(fs.readdirSync(app.config.backupUploadDir), []);
});

test('未登录或被拒绝的上传同样不残留上传文件', async () => {
    const alice = await setupAlice();
    const stranger = app.newSession();

    const anonymous = await uploadBackup(stranger, buildZip({ 'settings.json': 'x' }));
    const wrongServer = await (() => {
        const form = new FormData();
        form.append('handle', 'alice');
        form.append('serverId', '999');
        form.append('backup', new Blob([buildZip({ 'settings.json': 'x' })]), 'backup.zip');
        return alice.postForm('/api/users/backup-apply', form);
    })();

    assert.equal(anonymous.status, 401, anonymous.text);
    assert.equal(wrongServer.status, 403, wrongServer.text);
    assert.deepEqual(fs.readdirSync(app.config.backupUploadDir), []);
});

test('替换完成后删除旧目录失败，仍然返回成功，用户目录是备份内容', async () => {
    const alice = await setupAlice();
    writeTree({ 'alice/old.txt': 'old' });
    // 文件系统是外部边界：模拟删除旧目录时出错（例如目录被占用）
    const originalRm = fs.promises.rm;
    fs.promises.rm = async (target, options) => {
        if (path.basename(String(target)).startsWith('.trash-')) {
            throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        }
        return originalRm(target, options);
    };

    let res;
    try {
        res = await uploadBackup(alice, buildZip({ 'settings.json': '{"theme":"dark"}' }));
    } finally {
        fs.promises.rm = originalRm;
    }

    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.success, true);
    assert.deepEqual(readTree(path.join(dataRoot, 'alice')), { 'settings.json': '{"theme":"dark"}' });
});

test('应用备份的日志里记录的是校验过的客户端 IP，转发头里的 HTML 记为 unknown', async () => {
    app = await startTestApp({ env: { TRUSTED_PROXY: 'loopback' } });
    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
        const form = new FormData();
        form.append('backup', new Blob([buildZip({ 'a.txt': 'a' })], { type: 'application/zip' }), 'backup.zip');
        const res = await app.newSession().postForm('/api/users/backup-apply', form, {
            headers: { 'x-forwarded-for': '<script>alert(1)</script>' },
        });
        assert.equal(res.status, 401);
    } finally {
        console.log = originalLog;
    }

    const entry = logs.find(line => line.includes('backup-apply'));
    assert.ok(entry, '应该有一条应用备份的日志');
    assert.ok(!entry.includes('<script>'), entry);
    assert.match(entry, /"ip":"unknown"/);
});
