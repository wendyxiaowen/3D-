# Master-Slave Printer Polling Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 让主机（server-B）独占轮询所有打印机，从机（server-A）通过同步获取打印机实时状态，彻底消除两台服务器并发轮询导致的 ECONNRESET 离线误报。

**Architecture:** 在 `config.json` 加 `role` 字段区分主从。从机启动时跳过 `startPrinterConnections()`。主机每次 `doSync()` 在业务数据同步后，额外将 `printerStatus` POST 到从机新增的 `/api/printers/push` 端点；从机收到后存入内存，`GET /api/printers` 返回该缓存。

**Tech Stack:** Node.js (原生 http 模块)，CommonJS，无第三方依赖，无测试框架（手动验证）。

---

### Task 1: config 加 role 字段

**Files:**
- Modify: `config.json`
- Modify: `config-for-94.json`

**Step 1: 在 config.json（本机，主机）加 role 字段**

在 `config.json` 的顶层对象末尾（`sync` 字段之后）加：

```json
{
  "auth": { ... },
  "bambuPrinters": [ ... ],
  "flashForgePrinters": [ ... ],
  "sync": { ... },
  "role": "master"
}
```

**Step 2: 在 config-for-94.json（94电脑，从机）加 role 字段**

```json
{
  "auth": { ... },
  "bambuPrinters": [ ... ],
  "flashForgePrinters": [ ... ],
  "sync": { ... },
  "role": "slave"
}
```

**Step 3: 验证 JSON 格式正确**

```bash
node -e "JSON.parse(require('fs').readFileSync('config.json','utf8')); console.log('OK')"
node -e "JSON.parse(require('fs').readFileSync('config-for-94.json','utf8')); console.log('OK')"
```

Expected: 两行都输出 `OK`，无报错。

**Step 4: Commit**

```bash
git add config.json config-for-94.json
git commit -m "config: add role field for master/slave printer polling"
```

---

### Task 2: server.js — 读取 role，从机跳过轮询

**Files:**
- Modify: `server.js`（当前行 89 附近，以及行 1356）

**Step 1: 在 `_config` 初始化之后（行 89）立即读取 role**

找到：
```js
const _config = loadConfig();
```

在其正下方加一行：
```js
const _role = _config.role || 'master'; // 'master' 或 'slave'
```

**Step 2: 修改 `startPrinterConnections()`（行 1356）**

找到：
```js
// 启动所有打印机连接
function startPrinterConnections() {
  startBambuConnections();
  startFlashForgeConnections();
}
```

替换为：
```js
// 启动所有打印机连接
function startPrinterConnections() {
  if (_role === 'slave') {
    console.log('[角色] 从机模式，跳过打印机轮询，等待主机同步状态');
    return;
  }
  startBambuConnections();
  startFlashForgeConnections();
}
```

**Step 3: 手动验证（不重启服务器，只检查语法）**

```bash
node --check server.js
```

Expected: 无输出（语法正确）。

**Step 4: Commit**

```bash
git add server.js
git commit -m "feat: slave role skips printer polling on startup"
```

---

### Task 3: server.js — 从机状态存储 + GET /api/printers 分支

**Files:**
- Modify: `server.js`（同步变量声明区，行 1364 附近；以及行 1802）

**Step 1: 在同步变量声明区加从机状态变量**

找到：
```js
const _syncConfig = _config.sync || {};
```

在其上方加一行：
```js
let _remotePrinterStatus = null; // 从机：从主机同步来的打印机状态
```

**Step 2: 修改 `GET /api/printers`（行 1802）**

找到：
```js
  else if (req.url === '/api/printers' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify(printerStatus));
  }
```

替换为：
```js
  else if (req.url === '/api/printers' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
    const statusToReturn = (_role === 'slave') ? (_remotePrinterStatus || {}) : printerStatus;
    res.end(JSON.stringify(statusToReturn));
  }
```

**Step 3: 语法检查**

```bash
node --check server.js
```

Expected: 无输出。

**Step 4: Commit**

```bash
git add server.js
git commit -m "feat: slave returns synced printer status from GET /api/printers"
```

---

### Task 4: server.js — 新增 POST /api/printers/push 端点

**Files:**
- Modify: `server.js`（行 1802 附近，在 `GET /api/printers` 的 else if 块之后插入）

**Step 1: 在 `GET /api/printers` 块之后插入新端点**

找到：
```js
  else if (req.url.startsWith('/api/printers/') && req.url.endsWith('/rescan') && req.method === 'POST') {
```

在其上方插入：
```js
  else if (req.url === '/api/printers/push' && req.method === 'POST') {
    // 从机专用：接收主机推送的打印机状态
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body && body.printerStatus) {
          _remotePrinterStatus = body.printerStatus;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ ok: true }));
      } catch(e) {
        res.writeHead(400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  }
```

**Step 2: 语法检查**

```bash
node --check server.js
```

Expected: 无输出。

**Step 3: Commit**

```bash
git add server.js
git commit -m "feat: add POST /api/printers/push endpoint for slave to receive printer status"
```

---

### Task 5: server.js — 主机 doSync() 末尾推送打印机状态

**Files:**
- Modify: `server.js`（`doSync()` 函数，行 1590 附近）

**Step 1: 在 doSync() 中，更新同步游标之后、catch 之前插入 push 逻辑**

找到（在 `doSync()` 中）：
```js
    // 3. 更新同步游标（使用本机时间，而非对方服务器时间）
    _syncLastTime = syncStartTime;
    saveSyncState();

    // 重置失败计数和间隔
```

在 `saveSyncState();` 之后、`// 重置失败计数` 注释之前插入：

```js
    // 4. 推送打印机状态到从机（仅主机执行）
    if (_role === 'master') {
      const statusPayload = JSON.stringify({ printerStatus });
      httpRequest({
        hostname: _syncPeer.host,
        port: _syncPeer.port || 3000,
        path: '/api/printers/push',
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Length': Buffer.byteLength(statusPayload) }
      }, statusPayload).catch(e => {
        console.warn('[同步] 推送打印机状态失败:', e.message);
      });
    }

```

> 注意：这里用 `.catch()` 而不是 `await`，推送失败不影响业务数据同步结果。

**Step 2: 语法检查**

```bash
node --check server.js
```

Expected: 无输出。

**Step 3: Commit**

```bash
git add server.js
git commit -m "feat: master pushes printerStatus to slave after each doSync"
```

---

### Task 6: 端到端验证

**Step 1: 重启本机服务器（主机）**

```bash
# 停止当前进程（Ctrl+C），然后：
node server.js
```

观察日志，应看到：
- `[角色]` 相关日志**不出现**（主机不打印跳过日志）
- 正常的 `正在连接 FlashForge 打印机...` 和 Bambu MQTT 日志
- 每次同步后出现 `[同步] 推送打印机状态到从机` 或无输出（push 失败会有 warn）

**Step 2: 在 94 电脑更新 config-for-94.json → config.json**

将 `config-for-94.json` 的内容（含 `"role": "slave"`）覆盖到 94 电脑的 `config.json`，然后重启服务器。

观察 94 电脑日志，应看到：
```
[角色] 从机模式，跳过打印机轮询，等待主机同步状态
```
以及**不出现** `正在连接 FlashForge 打印机...`。

**Step 3: 验证从机打印机状态**

等待约 30 秒（一次同步周期），在 94 电脑浏览器访问：

```
http://localhost:3000
```

打开「每日记录」页，确认打印机卡片显示正常状态（来自主机同步），不再出现 ECONNRESET。

**Step 4: 验证主机打印机状态**

本机浏览器访问 `http://localhost:3000`，确认打印机卡片状态正常。

**Step 5: 最终 commit（如有残余未提交改动）**

```bash
git status
# 如有未提交文件：
git add <文件>
git commit -m "chore: finalize master-slave printer polling"
```
