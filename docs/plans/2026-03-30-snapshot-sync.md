# 快照同步扩展 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 将 `inventory`、`stockInLogs`、`products`、`schedules`、`materials` 纳入两台服务器的自动同步范围。

**Architecture:** 在 `data.json` 增加 `_snapshotUpdatedAt` 时间戳，每次客户端保存数据时更新该字段。同步时将快照数据附带在现有 `/api/sync/changes` 响应中，接收方通过 `applyRemoteSnapshot()` 比较版本号决定是否覆盖本地数据（last-write-wins）。

**Tech Stack:** Node.js, 原生 `http`/`fs` 模块，无额外依赖。

---

### Task 1：`loadData()` 迁移 — 初始化 `_snapshotUpdatedAt`

**Files:**
- Modify: `C:/Users/Administrator/Desktop/3d-server/server.js:122-125`

**Step 1: 在 `loadData()` 中读取文件后，若 `_snapshotUpdatedAt` 未设置则用文件 mtime 初始化**

找到第 122-125 行：
```js
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    _cachedData = data;
    return JSON.parse(JSON.stringify(data));
  }
```

替换为：
```js
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!data._snapshotUpdatedAt) {
      try { data._snapshotUpdatedAt = fs.statSync(DATA_FILE).mtimeMs; }
      catch(e) { data._snapshotUpdatedAt = Date.now(); }
    }
    _cachedData = data;
    return JSON.parse(JSON.stringify(data));
  }
```

**Step 2: 重启服务器，确认无报错**

```bash
# 在 Windows 终端中：
# 停止现有进程（通过任务管理器或 Claude Code）
# 再启动：
node C:/Users/Administrator/Desktop/3d-server/server.js
```

预期：正常启动，日志中无 `_snapshotUpdatedAt` 相关报错。

**Step 3: 验证 data.json 写入了 `_snapshotUpdatedAt`**

```bash
node -e "
const d = JSON.parse(require('fs').readFileSync('C:/Users/Administrator/Desktop/3d-server/data.json','utf8'));
console.log('_snapshotUpdatedAt:', d._snapshotUpdatedAt, new Date(d._snapshotUpdatedAt).toLocaleString());
"
```

预期：打印出一个合理的时间戳（接近 data.json 的最后修改时间）。

**Step 4: Commit**

```bash
git -C C:/Users/Administrator/Desktop/3d-server add server.js
git -C C:/Users/Administrator/Desktop/3d-server commit -m "feat(sync): init _snapshotUpdatedAt from file mtime on first load"
```

---

### Task 2：`POST /api/data` — 保存时更新 `_snapshotUpdatedAt`

**Files:**
- Modify: `C:/Users/Administrator/Desktop/3d-server/server.js:1809`

**Step 1: 在 `saveData(data)` 调用前插入时间戳更新**

找到第 1809 行：
```js
        saveData(data);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true, version: dataVersion}));
```

替换为：
```js
        data._snapshotUpdatedAt = Date.now();
        saveData(data);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true, version: dataVersion}));
```

**Step 2: 重启服务器，在浏览器中做任意一次保存操作（如修改设置后保存）**

**Step 3: 验证 `_snapshotUpdatedAt` 更新为当前时间**

```bash
node -e "
const d = JSON.parse(require('fs').readFileSync('C:/Users/Administrator/Desktop/3d-server/data.json','utf8'));
const age = Date.now() - d._snapshotUpdatedAt;
console.log('距上次保存:', age, 'ms（应小于30秒）');
"
```

预期：`age` 小于 30000。

**Step 4: Commit**

```bash
git -C C:/Users/Administrator/Desktop/3d-server add server.js
git -C C:/Users/Administrator/Desktop/3d-server commit -m "feat(sync): stamp _snapshotUpdatedAt on every client save"
```

---

### Task 3：新增 `applyRemoteSnapshot()` 函数

**Files:**
- Modify: `C:/Users/Administrator/Desktop/3d-server/server.js:1413`（在 `mergeRemoteChanges` 结束后插入）

**Step 1: 在第 1413 行（`getChangesSince` 和 `mergeRemoteChanges` 之间的空行）之前插入新函数**

找到第 1413 行（空行，紧跟 `getChangesSince` 的 `}`）：

在第 1413 行之后、`function mergeRemoteChanges` 之前插入：

```js
// 应用远端快照（inventory/stockInLogs/products/schedules/materials）
function applyRemoteSnapshot(snap) {
  if (!snap || !snap.version) return;
  const data = _cachedData ? _cachedData : loadData();
  const localVer = data._snapshotUpdatedAt || 0;
  if (snap.version <= localVer) return; // 本地更新，跳过
  if (snap.inventory   !== undefined) data.inventory   = snap.inventory;
  if (snap.stockInLogs !== undefined) data.stockInLogs = snap.stockInLogs;
  if (snap.products    !== undefined) data.products    = snap.products;
  if (snap.schedules   !== undefined) data.schedules   = snap.schedules;
  if (snap.materials   !== undefined) data.materials   = snap.materials;
  data._snapshotUpdatedAt = snap.version;
  saveData(data);
  dataVersion = Date.now();
  console.log(`[同步] 快照已更新 v${snap.version} (${new Date(snap.version).toLocaleTimeString()})`);
}

```

**Step 2: 重启服务器，确认无语法报错**

**Step 3: 快速手动测试**

```bash
node -e "
// 模拟调用：验证函数存在且不会崩溃
const { execSync } = require('child_process');
// 只检查语法
execSync('node --check C:/Users/Administrator/Desktop/3d-server/server.js');
console.log('语法检查通过');
"
```

预期：打印 `语法检查通过`，无报错。

**Step 4: Commit**

```bash
git -C C:/Users/Administrator/Desktop/3d-server add server.js
git -C C:/Users/Administrator/Desktop/3d-server commit -m "feat(sync): add applyRemoteSnapshot() for last-write-wins snapshot merge"
```

---

### Task 4：`getChangesSince()` — 附带快照数据

**Files:**
- Modify: `C:/Users/Administrator/Desktop/3d-server/server.js:1396-1412`

**Step 1: 扩展 `getChangesSince` 返回值，附加 `snapshot`**

找到第 1411 行：
```js
  return { serverId: _syncServerId, timestamp: Date.now(), changes, count };
```

替换为：
```js
  const result = { serverId: _syncServerId, timestamp: Date.now(), changes, count };
  const snapshotVer = data._snapshotUpdatedAt || 0;
  if (snapshotVer > since) {
    result.snapshot = {
      version:     snapshotVer,
      inventory:   data.inventory   || {},
      stockInLogs: data.stockInLogs || [],
      products:    data.products    || [],
      schedules:   data.schedules   || [],
      materials:   data.materials   || []
    };
  }
  return result;
```

**Step 2: 重启服务器，调用 API 验证快照出现在响应中**

```bash
# 用 node 调用本机 API（auth: admin:3dprint2026）
node -e "
const http = require('http');
const auth = Buffer.from('admin:3dprint2026').toString('base64');
http.get({host:'localhost',port:3000,path:'/api/sync/changes?since=0',headers:{'Authorization':'Basic '+auth}}, res=>{
  let b=''; res.on('data',d=>b+=d);
  res.on('end',()=>{
    const r = JSON.parse(b);
    console.log('has snapshot:', !!r.snapshot);
    if(r.snapshot) console.log('snapshot.version:', r.snapshot.version, '| products:', r.snapshot.products.length, '| stockInLogs:', r.snapshot.stockInLogs.length);
  });
});
"
```

预期：`has snapshot: true`，`products` 数量大于 0。

**Step 3: Commit**

```bash
git -C C:/Users/Administrator/Desktop/3d-server add server.js
git -C C:/Users/Administrator/Desktop/3d-server commit -m "feat(sync): include snapshot in getChangesSince response when updated"
```

---

### Task 5：`doSync()` — PULL 后应用快照

**Files:**
- Modify: `C:/Users/Administrator/Desktop/3d-server/server.js:1569-1575`

**Step 1: 在 PULL 处理代码后增加快照应用**

找到第 1569-1575 行：
```js
    const remoteData = pullRes.body;
    let pullMerged = 0;
    if (remoteData.changes && Object.keys(remoteData.changes).length > 0) {
      const result = mergeRemoteChanges(remoteData.changes, remoteData.serverId);
      pullMerged = result.merged;
      if (pullMerged > 0) {
        console.log(`[同步] 拉取并合并 ${pullMerged} 条变更`);
      }
    }
```

替换为：
```js
    const remoteData = pullRes.body;
    let pullMerged = 0;
    if (remoteData.changes && Object.keys(remoteData.changes).length > 0) {
      const result = mergeRemoteChanges(remoteData.changes, remoteData.serverId);
      pullMerged = result.merged;
      if (pullMerged > 0) {
        console.log(`[同步] 拉取并合并 ${pullMerged} 条变更`);
      }
    }
    if (remoteData.snapshot) {
      applyRemoteSnapshot(remoteData.snapshot);
    }
```

**Step 2: 重启服务器，等待约 30 秒（一个同步周期），查看日志**

预期日志（首次运行时，若对方数据更新）：
```
[同步] 快照已更新 v1743XXXXXXX (16:XX:XX)
```

**Step 3: Commit**

```bash
git -C C:/Users/Administrator/Desktop/3d-server add server.js
git -C C:/Users/Administrator/Desktop/3d-server commit -m "feat(sync): apply remote snapshot after PULL in doSync"
```

---

### Task 6：`/api/sync/merge` — PUSH 接收时应用快照

**Files:**
- Modify: `C:/Users/Administrator/Desktop/3d-server/server.js:1903-1905`

**Step 1: 在 `mergeRemoteChanges` 调用后增加快照应用**

找到第 1903-1905 行：
```js
        const result = mergeRemoteChanges(body.changes, body.serverId);
        res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify({ ok: true, merged: result.merged, skipped: result.skipped }));
```

替换为：
```js
        const result = mergeRemoteChanges(body.changes, body.serverId);
        if (body.snapshot) {
          applyRemoteSnapshot(body.snapshot);
        }
        res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify({ ok: true, merged: result.merged, skipped: result.skipped }));
```

**Step 2: 语法检查**

```bash
node --check C:/Users/Administrator/Desktop/3d-server/server.js && echo "OK"
```

预期：打印 `OK`。

**Step 3: Commit**

```bash
git -C C:/Users/Administrator/Desktop/3d-server add server.js
git -C C:/Users/Administrator/Desktop/3d-server commit -m "feat(sync): apply remote snapshot on /api/sync/merge (PUSH receiver)"
```

---

### Task 7：端到端验证

**Step 1: 重启本机服务器**

停止现有 node 进程，重新启动：
```bash
node C:/Users/Administrator/Desktop/3d-server/server.js
```

**Step 2: 等待 30 秒，检查日志是否出现快照同步日志**

预期：
```
[同步] 快照已更新 v17XXXXXXXXXX (XX:XX:XX)
```

**Step 3: 验证本机数据和94电脑一致**

```bash
node -e "
const http = require('http');
const auth = Buffer.from('admin:3dprint2026').toString('base64');
const local = JSON.parse(require('fs').readFileSync('C:/Users/Administrator/Desktop/3d-server/data.json','utf8'));
http.get({host:'192.168.3.39',port:3000,path:'/api/data',headers:{'Authorization':'Basic '+auth}},res=>{
  let b=''; res.on('data',d=>b+=d);
  res.on('end',()=>{
    const peer = JSON.parse(b);
    console.log('本机 products:', local.products.length, '| 94电脑 products:', peer.products.length);
    console.log('本机 stockInLogs:', (local.stockInLogs||[]).length, '| 94电脑 stockInLogs:', (peer.stockInLogs||[]).length);
    console.log('本机 schedules:', (local.schedules||[]).length, '| 94电脑 schedules:', (peer.schedules||[]).length);
    console.log('一致:', local.products.length === peer.products.length && (local.stockInLogs||[]).length === (peer.stockInLogs||[]).length);
  });
});
"
```

预期：三项数量一致，最后一行打印 `一致: true`。

**Step 4: 在94电脑上添加一个测试产品，等 30 秒后验证本机自动同步**

```bash
# 30秒后运行：
node -e "
const d = JSON.parse(require('fs').readFileSync('C:/Users/Administrator/Desktop/3d-server/data.json','utf8'));
console.log('最新产品:', d.products[d.products.length-1].name);
"
```

预期：显示刚才在94电脑添加的产品名称。

**Step 5: Final commit（如有遗漏改动）**

```bash
git -C C:/Users/Administrator/Desktop/3d-server status
```
