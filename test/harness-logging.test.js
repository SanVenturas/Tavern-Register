import assert from 'node:assert/strict';
import { test } from 'node:test';

// 导入 harness 即生效：之后所有 console 输出都应走 stderr。
import './helpers/harness.js';

/**
 * node --test 的测试子进程用 stdout 传递序列化的测试结果。日志行混进去时，
 * 运行器的解析器会把紧跟在一条结果消息后面的文本当成下一条消息的长度头读；
 * 以中文开头的日志（如 "[注册审计]"）第 3 个字节 ≥ 0x80，长度被算成负数，
 * 于是整段文本被当成序列化数据解析，报 "Unable to deserialize cloned data"。
 * 所以 harness 必须让每一个会写 stdout 的 console 方法都改写 stderr，而不只是 console.log。
 */
test('harness 让所有 console 方法都写 stderr，不写 stdout', () => {
    const written = { stdout: [], stderr: [] };
    const originals = {
        stdout: process.stdout.write,
        stderr: process.stderr.write,
    };
    for (const stream of ['stdout', 'stderr']) {
        process[stream].write = (chunk, ...rest) => {
            written[stream].push(String(chunk));
            const callback = rest.find((arg) => typeof arg === 'function');
            callback?.();
            return true;
        };
    }

    try {
        console.log('[管理员登录] log');
        console.info('[注册审计] info');
        console.debug('[调试] debug');
        console.dir({ 对象: 'dir' });
        console.dirxml('[调试] dirxml');
        console.table([{ 列: 'table' }]);
        console.count('[计数]');
        console.group('[分组]');
        console.groupEnd();
        console.time('[计时]');
        console.timeLog('[计时]');
        console.timeEnd('[计时]');
        console.warn('[警告] warn');
        console.error('[错误] error');
    } finally {
        process.stdout.write = originals.stdout;
        process.stderr.write = originals.stderr;
    }

    assert.deepEqual(written.stdout, []);
    const stderrText = written.stderr.join('');
    for (const expected of ['log', 'info', 'debug', 'dir', 'dirxml', 'table', '[计数]', '[分组]', '[计时]', 'warn', 'error']) {
        assert.ok(stderrText.includes(expected), `stderr 应包含 ${expected}`);
    }
});
