# 前端不引入构建步骤

前端继续使用纯 HTML、原生 JS 和手写 CSS，设计 token 用 CSS 变量表达，不引入 Tailwind、前端框架或任何构建步骤。本项目由站长自己部署，`start.sh` / `start.bat` 装完依赖就直接启动 Node，浏览器拿到的就是 `public/` 里的源文件；用户侧只有 4 个页面，构建工具带来的好处抵不过多出来的一步。

## Considered Options

- **Tailwind CLI 预编译，产物提交进仓库**：部署时不用编译，但每次改样式都要先编译，源文件和产物可能不一致；工具类写满 HTML 之后很难撤回。
- **Tailwind Play CDN**：官方说明不适合生产环境，而且依赖外部 CDN，国内访问不稳定。
