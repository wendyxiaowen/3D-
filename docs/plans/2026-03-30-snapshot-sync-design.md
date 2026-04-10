# 设计文档：快照同步扩展

**日期：** 2026-03-30
**目标：** 将材料仓库、入库记录、产品库、排期表纳入两台服务器的自动同步范围

---

## 背景

现有同步机制（`/api/sync/changes` + `/api/sync/merge`）只同步每日生产记录（`records`）。
`inventory`、`stockInLogs`、`products`、`schedules`、`materials` 从未参与同步，导致两台机器数据不一致。

**使用场景：** 94电脑（server-A, 192.168.3.39）负责操作，本机（server-B, 192.168.3.48）主要查看。

---

## 方案：快照版本号（Snapshot Versioning）

在 `data.json` 增加 `_snapshotUpdatedAt` 字段（毫秒时间戳），追踪快照类数据的最后修改时间。
同步时附带完整快照，接收方比较版本号，版本号更大的一方获胜（last-write-wins）。

**快照字段范围：** `inventory`, `stockInLogs`, `products`, `schedules`, `materials`

---

## 数据流

```
94电脑修改产品库/仓库/排期
  → POST /api/data 保存
  → _snapshotUpdatedAt = Date.now()

每30秒 doSync() 触发
  → PULL: 从对方拉取 /api/sync/changes?since=T
         响应体包含 snapshot: { version, inventory, stockInLogs, products, schedules, materials }
         若 remote.version > local._snapshotUpdatedAt → applyRemoteSnapshot()

  → PUSH: 把本地 changes 推送到对方 /api/sync/merge
         请求体同样携带 snapshot
         对方在 /api/sync/merge 处理器中调用 applyRemoteSnapshot()
```

---

## 改动清单（全在 server.js）

| # | 位置 | 说明 |
|---|------|------|
| 1 | `loadData()` | 迁移：若 `_snapshotUpdatedAt` 未设置，用 data.json 文件 mtime 初始化 |
| 2 | `POST /api/data` 处理器 | 保存前 `data._snapshotUpdatedAt = Date.now()` |
| 3 | `getChangesSince(since)` | 若 `_snapshotUpdatedAt > since`，在返回值中附加 `snapshot` 对象 |
| 4 | 新增 `applyRemoteSnapshot(snap)` | 版本比较，remote > local 则覆盖快照字段并保存 |
| 5 | `doSync()` PULL 后 | 调用 `applyRemoteSnapshot(remoteData.snapshot)` |
| 6 | `/api/sync/merge` 处理器 | 调用 `applyRemoteSnapshot(body.snapshot)` |

---

## applyRemoteSnapshot 逻辑

```js
function applyRemoteSnapshot(snap) {
  if (!snap || !snap.version) return;
  const data = _cachedData || loadData();
  const localVer = data._snapshotUpdatedAt || 0;
  if (snap.version <= localVer) return; // 本地更新，跳过
  if (snap.inventory  !== undefined) data.inventory  = snap.inventory;
  if (snap.stockInLogs !== undefined) data.stockInLogs = snap.stockInLogs;
  if (snap.products   !== undefined) data.products   = snap.products;
  if (snap.schedules  !== undefined) data.schedules  = snap.schedules;
  if (snap.materials  !== undefined) data.materials  = snap.materials;
  data._snapshotUpdatedAt = snap.version;
  saveData(data);
  dataVersion = Date.now(); // 触发前端刷新
  console.log(`[同步] 快照已更新 (v${snap.version})`);
}
```

---

## 首次部署迁移

`loadData()` 中自动检测：若 `_snapshotUpdatedAt` 不存在，读取 data.json 文件的 mtime 作为初始版本号。
由于94电脑的数据更新（mtime 更大），第一次同步会自动将94电脑数据同步到本机，无需手动操作。

---

## 冲突处理

时间戳更大（更晚修改）的一方获胜。
对"一台改一台看"的场景完全适用，极低概率的双向冲突也能自动解决。
