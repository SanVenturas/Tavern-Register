import js from '@eslint/js';
import html from 'eslint-plugin-html';
import globals from 'globals';

export default [
    // 主工作目录下可能有其他会话的 worktree
    { ignores: ['.claude/', 'data/'] },
    js.configs.recommended,
    {
        rules: {
            // 名字以 _ 开头表示有意不用，例如解构时去掉一个字段；
            // vars: 'local'：admin.js 的全局函数由 HTML 里的 onclick 调用，ESLint 看不到
            'no-unused-vars': ['error', { vars: 'local', varsIgnorePattern: '^_', argsIgnorePattern: '^_', caughtErrors: 'none' }],
        },
    },
    {
        files: ['src/**/*.js', 'test/**/*.js', '*.js'],
        languageOptions: { globals: globals.node },
    },
    {
        files: ['public/**/*.{js,html}'],
        plugins: { html },
        languageOptions: { globals: globals.browser },
    },
    {
        // 后台的脚本用普通 <script> 引入，不是模块
        files: ['public/admin.js', 'public/admin-login.html'],
        languageOptions: { sourceType: 'script' },
    },
    {
        files: ['public/admin.js'],
        rules: {
            'no-restricted-globals': ['error', { name: 'fetch', message: '用 adminFetch，会话过期时才会提示并回到登录页。' }],
        },
    },
];
