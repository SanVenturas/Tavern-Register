import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('.env.example 里每个设置只出现一次', () => {
    // 同一个设置写两次时，dotenv 以后面的为准：用户只改前面那个，不会生效
    const example = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
    // 注释掉的可选设置也算：用户取消注释后同样会重复
    const names = [...example.matchAll(/^(?:#\s*)?([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]);

    assert.ok(names.length > 0, '应能从 .env.example 里读到设置');
    assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), []);
});
