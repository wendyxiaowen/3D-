# 主从轮询设计文档

**日期**: 2026-03-30
**问题**: 两台服务器同时轮询同一台 FlashForge 打印机，导致并发连接冲突，交替出现 ECONNRESET 离线误报
**方案**: C1 — config 开关主从角色，从机跳过轮询，通过同步获取打印机状态

---

## 背景

- 本机（server-B, 192.168.3.48）和 94电脑（server-A, 192.168.3.39）各自独立轮询所有打印机
- FlashForge Adventurer 5M 的 HTTP API（端口 8899）并发连接数有限
- 两台服务器同时轮询时，其中一台会收到 ECONNRESET，错误标记打印机为离线
- 网络路由正常（均在 192.168.0.0/21 子网内），问题是软件并发冲突

---

## 架构

```
本机 server-B（master）          94电脑 server-A（slave）
┌─────────────────────┐          ┌─────────────────────┐
│  轮询所有打印机      │          │  不轮询打印机        │
│  printerStatus      │──push──▶ │  _remotePrinterStatus│
│  doSync()           │◀──────── │  doSync()            │
│  业务数据同步        │──────── ▶│  业务数据同步        │
└─────────────────────┘          └─────────────────────┘
         │                                  │
    /api/printers                      /api/printers
    返回本地状态                        返回同步状态
```

---

## 详细设计

### 1. Config 字段

```json
// config.json（本机，主机）
"role": "master"

// config-for-94.json（94电脑，从机）
"role": "slave"
```

`role` 缺省值为 `"master"`，向后兼容（不加字段则行为不变）。

### 2. 启动逻辑

```js
const _role = _config.role || 'master';

function startPrinterConnections() {
  if (_role === 'slave') {
    console.log('[角色] 从机模式，跳过打印机轮询，等待主机同步状态');
    return;
  }
  startBambuConnections();
  startFlashForgeConnections();
}
```

### 3. 从机状态存储

```js
let _remotePrinterStatus = null; // 从主机同步来的打印机状态

// GET /api/printers 修改：
// 从机返回 _remotePrinterStatus，主机返回本地 printerStatus
```

### 4. 新增接口：POST /api/printers/push

从机新增此接口，接收主机推送的打印机状态：

```
POST /api/printers/push
Body: { printerStatus: { ... } }

从机收到后存入 _remotePrinterStatus
```

需要 Basic Auth 认证（复用现有认证）。

### 5. 主机 doSync() 扩展

在现有业务数据同步完成后，额外推送打印机状态到从机：

```
doSync() 末尾追加：
  POST peer/api/printers/push
  Body: { printerStatus: <当前 printerStatus> }
```

失败时只打日志，不影响业务数据同步。

### 6. GET /api/printers 修改

```js
if (_role === 'slave') {
  res.end(JSON.stringify(_remotePrinterStatus || {}));
} else {
  res.end(JSON.stringify(printerStatus));
}
```

---

## 改动范围

| 文件 | 改动内容 | 行数估计 |
|------|---------|---------|
| `server.js` | 读 role、跳过启动、push 端点、doSync 扩展、GET /api/printers 分支 | ~35行 |
| `config.json` | 加 `"role": "master"` | 1行 |
| `config-for-94.json` | 加 `"role": "slave"` | 1行 |

前端 `index.html` 无需修改。

---

## 约束与边界

- 打印机状态同步延迟 ≤ 30秒（复用现有 intervalMs）
- 主机宕机时，从机显示最后一次同步的状态（不清空），直到同步恢复
- Bambu 打印机（MQTT）和 FlashForge 均适用，无需分别处理
- 不改变任何业务数据同步逻辑
