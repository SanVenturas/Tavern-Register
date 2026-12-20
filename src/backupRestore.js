import AdmZip from 'adm-zip';
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

/**
 * 备份本身有问题（不是合法 zip、路径越界、超过上限）。调用方应返回 4xx，原数据未被改动。
 */
export class BackupRejectedError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BackupRejectedError';
    }
}

/**
 * 把 zip 备份恢复为用户目录。
 *
 * 顺序：先完整解析和校验 zip → 解压到同一数据根目录下的临时目录 → 原子地替换用户目录。
 * 任何一步失败都会删除临时目录，原用户目录保持不动。
 *
 * @param {object} options
 * @param {string} options.zipPath 上传的 zip 文件
 * @param {string} options.userRoot 用户数据目录（必须已校验位于数据根目录下）
 * @param {number} options.maxEntries 条目数上限
 * @param {number} options.maxUncompressedBytes 解压后总大小上限（字节）
 */
export async function restoreUserBackup({ zipPath, userRoot, maxEntries, maxUncompressedBytes }) {
    const resolvedUserRoot = path.resolve(userRoot);
    const parentDir = path.dirname(resolvedUserRoot);
    const baseName = path.basename(resolvedUserRoot);

    const entries = readEntries(zipPath);
    checkLimits(entries, { maxEntries, maxUncompressedBytes });
    const planned = planEntries(entries, resolvedUserRoot);

    // 临时目录与用户目录位于同一父目录下，保证 rename 在同一文件系统内是原子的。
    // 以点开头：normalizeHandle 只产生 [a-z0-9-_]，不会与任何用户目录同名。
    const suffix = `${baseName}-${crypto.randomBytes(6).toString('hex')}`;
    const tempDir = path.join(parentDir, `.restore-${suffix}`);
    const trashDir = path.join(parentDir, `.trash-${suffix}`);

    await fsPromises.mkdir(tempDir, { recursive: true });
    try {
        for (const { entry, relativePath } of planned) {
            const targetPath = path.join(tempDir, relativePath);
            if (entry.isDirectory) {
                await fsPromises.mkdir(targetPath, { recursive: true });
                continue;
            }
            await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
            await fsPromises.writeFile(targetPath, readEntryData(entry));
        }
        await swapDirectories({ tempDir, userRoot: resolvedUserRoot, trashDir });
    } catch (error) {
        await fsPromises.rm(tempDir, { recursive: true, force: true });
        throw error;
    }
    // 此时用户目录已经替换成功，删除旧目录失败不影响结果，只记一条警告（残留目录以 .trash- 开头）
    try {
        await fsPromises.rm(trashDir, { recursive: true, force: true });
    } catch (error) {
        console.warn(`[备份恢复] 用户目录已替换，但删除旧目录失败，请手动删除 ${trashDir}：${error?.message || error}`);
    }

    return { entryCount: entries.length };
}

function readEntries(zipPath) {
    try {
        return new AdmZip(zipPath).getEntries();
    } catch {
        throw new BackupRejectedError('备份文件不是有效的 zip 文件');
    }
}

/**
 * 按中央目录里声明的条目数和解压后大小检查上限。adm-zip 解压时按声明的大小分配缓冲区，
 * 并以它作为 zlib 的输出上限，所以实际解压量不会超过这里统计的总和。
 */
function checkLimits(entries, { maxEntries, maxUncompressedBytes }) {
    if (entries.length > maxEntries) {
        throw new BackupRejectedError(`备份条目过多（${entries.length} 个，上限 ${maxEntries} 个）`);
    }
    const totalBytes = entries.reduce((sum, entry) => sum + (entry.header.size || 0), 0);
    if (totalBytes > maxUncompressedBytes) {
        throw new BackupRejectedError(`备份解压后大小超过上限（${formatBytes(totalBytes)}，上限 ${formatBytes(maxUncompressedBytes)}）`);
    }
}

function formatBytes(bytes) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 校验每个条目的目标路径：必须等于用户目录本身，或位于"用户目录 + 路径分隔符"之下。
 * 有一个越界就拒绝整个备份。返回每个条目相对用户目录的路径。
 */
function planEntries(entries, resolvedUserRoot) {
    return entries.map((entry) => {
        const entryName = entry.entryName.replace(/\\/g, '/');
        const targetPath = path.resolve(resolvedUserRoot, entryName);
        if (targetPath !== resolvedUserRoot && !targetPath.startsWith(resolvedUserRoot + path.sep)) {
            throw new BackupRejectedError(`备份中包含越界路径：${entryName}`);
        }
        return { entry, relativePath: path.relative(resolvedUserRoot, targetPath) };
    });
}

/**
 * 读出条目内容。adm-zip 以声明的大小作为 zlib 的输出上限，但声明为 0 时不设上限，
 * 所以声明为 0 的条目不解压：内容为空时 CRC 必为 0，否则就是谎报大小。
 * 数据损坏、CRC 不符、实际大小超过声明都视为备份无效。
 */
function readEntryData(entry) {
    if (!entry.header.size) {
        if (entry.header.crc !== 0) {
            throw new BackupRejectedError(`备份条目已损坏：${entry.entryName}`);
        }
        return Buffer.alloc(0);
    }
    try {
        return entry.getData();
    } catch {
        throw new BackupRejectedError(`备份条目已损坏：${entry.entryName}`);
    }
}

/** 原目录 → 待删除目录，临时目录 → 用户目录；第二步失败时把原目录改回去 */
async function swapDirectories({ tempDir, userRoot, trashDir }) {
    let movedOriginal = false;
    try {
        await fsPromises.rename(userRoot, trashDir);
        movedOriginal = true;
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            throw error;
        }
    }
    try {
        await fsPromises.rename(tempDir, userRoot);
    } catch (error) {
        if (movedOriginal) {
            await fsPromises.rename(trashDir, userRoot);
        }
        throw error;
    }
}
