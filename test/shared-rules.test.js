/**
 * 浏览器不能引用 src/ 里的代码，有几条规则在 public/portal.js 里又写了一份。
 * 这里比对两边，防止只改了其中一边。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as portal from '../public/portal.js';
import { CODE_COOLDOWN } from '../src/emailService.js';
import { EMAIL_PATTERN } from '../src/registration.js';
import { normalizeHandle } from '../src/sillyTavernClient.js';

const USERNAMES = [
    'alice', 'Alice', '  alice  ', 'test123', 'my_name', 'my-name', 'Test 123', 'a.b@c', '-alice-', '张三', '李four', '---', '',
];

test('前端推算的“登录时查找的用户名”和后端规范化的结果一致', () => {
    for (const username of USERNAMES) {
        assert.equal(portal.lookedUpUsername(username), normalizeHandle(username), `用户名：“${username}”`);
    }
});

test('注册页显示的用户名提交后，后端不会再改动', () => {
    for (const username of USERNAMES) {
        const shown = portal.kebabUsername(username);
        assert.equal(normalizeHandle(shown), shown, `用户名：“${username}”`);
    }
});

test('前后端的邮箱格式规则一致', () => {
    assert.equal(String(portal.EMAIL_PATTERN), String(EMAIL_PATTERN));
});

test('前端重发验证码的倒计时和后端的冷却时间一致', () => {
    assert.equal(portal.RESEND_SECONDS * 1000, CODE_COOLDOWN);
});
