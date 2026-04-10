# 3D打印部门管理系统

## 项目简介
基于 Node.js 的 3D 打印机管理系统，提供打印任务管理、打印机实时状态监控、数据统计等功能。单文件前端 + 单文件后端架构，无需构建工具。

## 技术栈
- 运行环境: Node.js (原生 http 模块，零依赖)
- 前端: 单文件 index.html (原生 HTML/CSS/JS)
- 图表: Chart.js 4.4 (CDN)
- 导出: xlsx-js-style (CDN)
- 数据存储: JSON 文件 (data.json)
- 认证: HTTP Basic Auth

## 项目结构
```
server.js          - 后端服务器 (HTTP API + 打印机通信)
index.html         - 前端单页应用 (所有 UI 逻辑)
config.json        - 打印机配置和认证凭据 (敏感，已 gitignore)
data.json          - 运行时数据存储 (已 gitignore)
启动服务器.bat      - 简单启动脚本
start-server.bat   - 带自动重启的启动脚本
```

## 常用命令
- `node server.js` - 启动服务器 (端口 3000)
- 双击 `启动服务器.bat` 或 `start-server.bat` 启动

## 打印机类型
- **Bambu (P1S)**: 通过 MQTT over TLS (端口 8883) 通信，使用 serial + accessCode 认证
- **FlashForge**: 通过 HTTP API (端口 8899) 通信，使用 serial + checkCode 认证

## 编码规范
- 使用中文注释
- server.js 使用 CommonJS (require)
- 前端不使用任何框架或构建工具，保持原生 JS
- 配置和凭据必须放在 config.json 中，不要硬编码在源代码里

## 注意事项
- 不要修改 config.json (包含真实打印机凭据和密码)
- 不要修改 data.json (运行时生成的业务数据)
- index.html 文件很大 (单文件 SPA)，修改时注意定位准确
- 服务器端口固定为 3000
- 数据写入使用写队列串行化，防止并发写冲突
