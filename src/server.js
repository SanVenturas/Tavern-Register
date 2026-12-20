// 启动脚本：读取环境变量、创建应用、开始监听并挂载定时任务。
// 应用本身的装配在 app.js 的 createApp 中，导入它不会产生任何副作用。
import 'dotenv/config';

import { loadConfig } from './config.js';
import { createApp } from './app.js';

const CLEANUP_INTERVAL = 60 * 60 * 1000; // 每小时清理过期记录
const STORAGE_LIMIT_CHECK_INTERVAL = 60 * 1000; // 每分钟检查存储限额（各服务器再按自己的间隔节流）

let config;
let app;
try {
    config = loadConfig(process.env);
    app = createApp({ config });
} catch (error) {
    // 配置不安全或无效时（例如仍在使用默认管理员密码），打印原因并以非零状态退出
    console.error(`TavernRegister 启动失败：${error.message}`);
    process.exit(1);
}
const { cleanupExpiredRecords, enforceStorageLimits } = app.locals.maintenance;

setInterval(() => {
    cleanupExpiredRecords();
}, CLEANUP_INTERVAL);

setInterval(() => {
    enforceStorageLimits();
}, STORAGE_LIMIT_CHECK_INTERVAL);

const port = config.port;
const host = config.host ?? '0.0.0.0';
const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host.includes(':') ? `[${host}]` : host;

app.listen(port, host, () => {
    console.log(`TavernRegister listening on http://${displayHost}:${port} (bound to ${host})`);
});
