const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tls = require('tls');

const PORT = 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const HTML_FILE = path.join(__dirname, 'index.html');
const CONFIG_FILE = path.join(__dirname, 'config.json');
let dataVersion = Date.now();

// 加载打印机配置（凭据从 config.json 读取，不再硬编码在源代码中）
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    // 首次运行：将默认配置写入 config.json，然后提示用户
    const defaultConfig = {
      bambuPrinters: [
        { id: 1, name: '#1 Bambu-P1S', host: '192.168.3.110', serial: 'YOUR_SERIAL', accessCode: 'YOUR_ACCESS_CODE' },
        { id: 2, name: '#2 Bambu-P1S', host: '192.168.3.176', serial: 'YOUR_SERIAL', accessCode: 'YOUR_ACCESS_CODE' },
        { id: 3, name: '#3 Bambu-P1S', host: '192.168.2.119', serial: 'YOUR_SERIAL', accessCode: 'YOUR_ACCESS_CODE' },
        { id: 4, name: '#4 Bambu-P1S', host: '192.168.3.157', serial: 'YOUR_SERIAL', accessCode: 'YOUR_ACCESS_CODE' },
        { id: 5, name: '#5 Bambu-P1S', host: '192.168.3.218', serial: 'YOUR_SERIAL', accessCode: 'YOUR_ACCESS_CODE' },
      ],
      flashForgePrinters: [
        { id: 6, name: '#6 3D001', host: '192.168.3.181', serial: 'YOUR_SERIAL', checkCode: 'YOUR_CHECK_CODE' },
        { id: 7, name: '#7 3D002', host: '192.168.2.204', serial: 'YOUR_SERIAL', checkCode: 'YOUR_CHECK_CODE' },
        { id: 8, name: '#8 3D003', host: '192.168.3.117', serial: 'YOUR_SERIAL', checkCode: 'YOUR_CHECK_CODE' },
        { id: 9, name: '#9 3D004', host: '192.168.2.222', serial: 'YOUR_SERIAL', checkCode: 'YOUR_CHECK_CODE' },
        { id: 10, name: '#10 3D005', host: '192.168.3.84', serial: 'YOUR_SERIAL', checkCode: 'YOUR_CHECK_CODE' },
      ]
    };
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(defaultConfig, null, 2), 'utf8');
      console.warn('[警告] 未找到 config.json，已生成默认配置文件。请编辑 config.json 填入真实的打印机凭据。');
    } catch (writeErr) {
      console.error('[错误] 无法写入默认配置文件:', writeErr.message);
    }
    return defaultConfig;
  }
}
const _config = loadConfig();

// 内存数据缓存，避免每次都同步读写磁盘
let _cachedData = null;
// 写队列：串行化所有磁盘写操作，防止并发写同一临时文件
let _writeQueue = Promise.resolve();

function loadData() {
  // 优先使用内存缓存，避免频繁同步读磁盘
  if (_cachedData) return JSON.parse(JSON.stringify(_cachedData));
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    _cachedData = data;
    return JSON.parse(JSON.stringify(data));
  }
  catch { const def = { settings: null, materials: null, products: null, records: {} }; _cachedData = def; return JSON.parse(JSON.stringify(def)); }
}

// 尝试用去掉乱码后的残余文字匹配已知名称列表
function _fuzzyMatchCorrupted(corrupted, knownNames) {
  const cleaned = corrupted.replace(/\uFFFD/g, '');
  if (cleaned.length < 2) return null;
  // 1. 精确子串：清理后文字是某个已知名的子串
  let best = null, bestLen = 0;
  for (const n of knownNames) {
    if (n.includes(cleaned) && n.length > bestLen) { best = n; bestLen = n.length; }
  }
  if (best) return best;
  // 2. 逐字符匹配：已知名去掉部分字符后等于清理版
  for (const n of knownNames) {
    let ci = 0;
    for (let ni = 0; ni < n.length && ci < cleaned.length; ni++) {
      if (n[ni] === cleaned[ci]) ci++;
    }
    if (ci === cleaned.length && cleaned.length >= n.length * 0.5) return n;
  }
  return null;
}

// 修复因 UTF-8 分包导致的乱码字段（启动时调用一次）
function repairCorruptedData(data) {
  if (!data || !data.records) return;
  const matNames = (data.materials || []).map(m => m.name);
  const prodNames = (data.products || []).map(p => p.name);
  const prodSet = new Set(prodNames);
  const matSet = new Set(matNames);
  let fixed = 0;
  for (const [date, day] of Object.entries(data.records)) {
    if (!day.items) continue;
    for (const it of day.items) {
      // 修复 material：含 FFFD 或不在已知材料列表中
      if (it.material && (it.material.includes('\uFFFD') || (!matSet.has(it.material) && it.material.length > 1))) {
        const match = _fuzzyMatchCorrupted(it.material, matNames);
        if (match && match !== it.material) {
          console.log(`[数据修复] ${date} #${it.machine} 材料 "${it.material}" → "${match}"`);
          it.material = match;
          fixed++;
        } else if (it.material.includes('\uFFFD')) {
          it.material = it.material.replace(/\uFFFD/g, '');
          fixed++;
        }
      }
      // 修复 productName：含 FFFD 或不在已知产品列表中（仅对自动记录）
      if (it.productName && it.autoRecord && (it.productName.includes('\uFFFD') || !prodSet.has(it.productName))) {
        const match = _fuzzyMatchCorrupted(it.productName, prodNames);
        if (match && match !== it.productName) {
          console.log(`[数据修复] ${date} #${it.machine} 产品 "${it.productName}" → "${match}"`);
          it.productName = match;
          // 同时用产品库数据修复关联字段
          const prod = (data.products || []).find(p => p.name === match);
          if (prod) {
            if (prod.material) it.material = prod.material;
            if (prod.weight) it.weight = prod.weight;
            if (prod.price) it.price = prod.price;
          }
          fixed++;
        } else if (it.productName.includes('\uFFFD')) {
          it.productName = it.productName.replace(/\uFFFD/g, '');
          fixed++;
        }
      }
    }
  }
  if (fixed > 0) {
    console.log(`[数据修复] 共修复 ${fixed} 处乱码`);
    saveData(data);
  }
}

function saveData(data) {
  dataVersion = Date.now();
  // 序列化 JSON 并清理乱码
  let json = JSON.stringify(data, null, 2);
  json = json.replace(/[\uFFFD\uD800-\uDFFF]/g, '');
  // 用清理后的 JSON 重建缓存，确保内存中也没有乱码
  _cachedData = JSON.parse(json);
  // 通过写队列串行化磁盘写操作
  _writeQueue = _writeQueue.then(() => new Promise((resolve) => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, json, 'utf8', (err) => {
      if (err) { console.error('写入数据失败:', err); resolve(); return; }
      fs.rename(tmp, DATA_FILE, (err2) => {
        if (err2) console.error('重命名数据文件失败:', err2);
        resolve();
      });
    });
  }));
}

// ═══════════════════════════════════════════════════════
// Bambu Lab P1S MQTT 连接
// ═══════════════════════════════════════════════════════
const BAMBU_PRINTERS = _config.bambuPrinters || [];

// 打印机实时状态存储
const printerStatus = {};

// 打印机上一次状态（用于检测状态转换，自动录入记录）
const printerPrevState = {};

// 打印机是否已完成首次状态初始化（防止服务器重启时产生重复记录）
const printerInitialized = new Set();

// FlashForge 手动触发重新扫描 IP 的函数注册表 { printerId: triggerFn }
const scanTriggers = {};

// 从 gcode 文件名匹配产品库
function matchProductFromGcode(gcodeFile, products) {
  if (!gcodeFile || !products || !products.length) return null;
  let name = gcodeFile.replace(/^.*[\/\\]/, '')
    .replace(/\.gcode\.3mf$/i, '')
    .replace(/\.(3mf|gcode)$/i, '')
    .replace(/_\d+$/, '');
  if (!name) return null;
  // 优先精确匹配
  for (const p of products) {
    if (name === p.name) return p;
  }
  // 模糊匹配：产品名至少3个字符才允许包含匹配，防止短名误匹配
  for (const p of products) {
    if (p.name.length >= 3 && (name.includes(p.name) || p.name.includes(name))) return p;
  }
  return null;
}

// 服务端库存扣减（自动记录时调用）
function deductInventory(data, materialName, weightG) {
  if (!materialName || !weightG || weightG <= 0) return;
  if (!data.inventory) data.inventory = {};
  if (!data.inventory[materialName]) data.inventory[materialName] = { stockG: 0, minStockG: 3000 };
  data.inventory[materialName].stockG = Math.max(0, data.inventory[materialName].stockG - weightG);
}

// 检查打印机状态转换，自动创建/完成每日记录
function checkPrinterTransitions() {
  const now = new Date();
  const todayStr = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
  // 直接操作最新缓存数据，避免旧快照覆盖用户新提交的数据
  const data = _cachedData ? _cachedData : loadData();
  let changed = false;

  for (const [id, status] of Object.entries(printerStatus)) {
    if (!status.connected) continue;
    const curr = { gcodeState: status.gcodeState, gcodeFile: status.gcodeFile };

    // 首次获取状态时只记录当前状态，不触发自动记录（防止服务器重启产生重复记录）
    if (!printerInitialized.has(id)) {
      printerInitialized.add(id);
      printerPrevState[id] = { ...curr, startTime: curr.gcodeState === 'RUNNING' ? Date.now() : null };
      console.log(`[初始化] #${id} 当前状态: ${curr.gcodeState}`);

      if (curr.gcodeState !== 'RUNNING') {
        // 打印机已停止：结算最近3天内所有未完成的自动记录
        for (let daysAgo = 0; daysAgo <= 3; daysAgo++) {
          const d = new Date(now); d.setDate(d.getDate() - daysAgo);
          const dateStr = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
          if (!data.records[dateStr]) continue;
          for (const it of data.records[dateStr].items) {
            if (it.machine == id && it.autoRecord && !it.printEndTime) {
              it.printEndTime = now.toISOString();
              const elapsed = (Date.now() - new Date(it.printStartTime).getTime()) / 3600000;
              it.time = Math.round(elapsed * 10) / 10;
              it.remark = (it.remark ? it.remark + ' ' : '') + '(服务器重启后自动结算)';
              changed = true;
              console.log(`[初始化] #${id} 结算 ${dateStr} 未完成记录: ${it.productName}, 耗时 ${it.time}h`);
            }
          }
        }
      } else {
        // 打印机正在运行：检查今天是否已有该机台的未完成记录，没有则补创建
        if (!data.records[todayStr]) data.records[todayStr] = { off: false, items: [] };
        const openRec = data.records[todayStr].items.find(it =>
          it.machine == id && it.autoRecord && !it.printEndTime
        );
        if (!openRec) {
          const matched = matchProductFromGcode(curr.gcodeFile, data.products || []);
          const cleanName = sanitizeString((curr.gcodeFile || '').replace(/^.*[\/\\]/, '')
            .replace(/\.gcode\.3mf$/i, '').replace(/\.(3mf|gcode)$/i, ''));
          data.records[todayStr].items.push({
            machine: parseInt(id),
            status: 'running',
            productName: matched ? matched.name : (cleanName || '未知产品'),
            material: matched ? matched.material : (status.liveMaterial || ''),
            weight: matched ? matched.weight : 0,
            qty: matched ? (matched.qty || 1) : 1,
            time: matched ? (matched.time || 0) : 0,
            price: matched ? matched.price : 0,
            remark: (!matched && !status.liveMaterial) ? '更换材料' : '',
            autoRecord: true,
            printStartTime: now.toISOString(),
            printEndTime: null,
            _gcodeFile: curr.gcodeFile
          });
          changed = true;
          const _w1 = matched ? matched.weight : 0, _q1 = matched ? (matched.qty || 1) : 1;
          if (_w1 > 0) deductInventory(data, matched ? matched.material : (status.liveMaterial || ''), _w1 * _q1);
          console.log(`[初始化] #${id} 重启时正在打印，补创建记录: ${cleanName || curr.gcodeFile}`);
        }
      }
      continue;
    }

    const prev = printerPrevState[id] || { gcodeState: 'UNKNOWN', gcodeFile: '' };

    // 非RUNNING → RUNNING：开始打印，自动创建记录
    if (curr.gcodeState === 'RUNNING' && prev.gcodeState !== 'RUNNING') {
      if (!data.records[todayStr]) data.records[todayStr] = { off: false, items: [] };
      const day = data.records[todayStr];

      // 避免重复：同一机台只要有未完成的自动记录就不再创建
      const exists = day.items.find(it =>
        it.machine == id && it.autoRecord && !it.printEndTime
      );
      if (!exists) {
        const matched = matchProductFromGcode(curr.gcodeFile, data.products || []);
        const cleanName = sanitizeString((curr.gcodeFile || '').replace(/^.*[\/\\]/, '')
          .replace(/\.gcode\.3mf$/i, '').replace(/\.(3mf|gcode)$/i, ''));

        day.items.push({
          machine: parseInt(id),
          status: 'running',
          productName: matched ? matched.name : (cleanName || '未知产品'),
          material: matched ? matched.material : (status.liveMaterial || ''),
          weight: matched ? matched.weight : 0,
          qty: matched ? (matched.qty || 1) : 1,
          time: matched ? (matched.time || 0) : 0,
          price: matched ? matched.price : 0,
          remark: (!matched && !status.liveMaterial) ? '更换材料' : '',
          autoRecord: true,
          printStartTime: now.toISOString(),
          printEndTime: null,
          _gcodeFile: curr.gcodeFile
        });
        changed = true;
        const _w2 = matched ? matched.weight : 0, _q2 = matched ? (matched.qty || 1) : 1;
        if (_w2 > 0) deductInventory(data, matched ? matched.material : (status.liveMaterial || ''), _w2 * _q2);
        console.log(`[自动记录] #${id} 开始打印: ${cleanName || curr.gcodeFile}`);
      }
      printerPrevState[id] = { ...curr, startTime: Date.now() };
    }
    // RUNNING → FINISH/IDLE/FAILED：打印结束，填入耗时
    else if (prev.gcodeState === 'RUNNING' &&
             (curr.gcodeState === 'FINISH' || curr.gcodeState === 'IDLE' || curr.gcodeState === 'FAILED')) {
      if (!data.records[todayStr]) data.records[todayStr] = { off: false, items: [] };
      const day = data.records[todayStr];

      // 查找该机台未完成的自动记录（先查今天，找不到则向前搜索最近3天，解决跨午夜问题）
      let rec = day.items.find(it =>
        it.machine == id && it.autoRecord && !it.printEndTime
      );
      if (!rec) {
        for (let daysAgo = 1; daysAgo <= 3 && !rec; daysAgo++) {
          const d = new Date(now); d.setDate(d.getDate() - daysAgo);
          const dateStr = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
          if (data.records[dateStr]) {
            rec = data.records[dateStr].items.find(it =>
              it.machine == id && it.autoRecord && !it.printEndTime
            );
          }
        }
      }
      if (rec) {
        rec.printEndTime = now.toISOString();
        if (curr.gcodeState === 'FAILED') rec.remark = '打印失败';
        changed = true;
        console.log(`[自动记录] #${id} 完成打印`);
      }
      printerPrevState[id] = { ...curr, startTime: null };
    }
    else {
      printerPrevState[id] = { ...prev, gcodeState: curr.gcodeState, gcodeFile: curr.gcodeFile };

      // 若打印机持续运行但今日无未完成记录（可能因客户端推送竞争导致记录丢失），自动补录
      if (curr.gcodeState === 'RUNNING') {
        if (!data.records[todayStr]) data.records[todayStr] = { off: false, items: [] };
        const openRec = data.records[todayStr].items.find(it =>
          it.machine == id && it.autoRecord && !it.printEndTime
        );
        // 已有记录但材料为空：尝试从设备实时数据回填
        if (openRec && !openRec.material && status.liveMaterial) {
          openRec.material = status.liveMaterial;
          changed = true;
          console.log(`[材料回填] #${id} 从设备获取材料: ${status.liveMaterial}`);
        }
        if (!openRec) {
          const matched = matchProductFromGcode(curr.gcodeFile, data.products || []);
          const cleanName = sanitizeString((curr.gcodeFile || '').replace(/^.*[\/\\]/, '')
            .replace(/\.gcode\.3mf$/i, '').replace(/\.(3mf|gcode)$/i, ''));
          const startTime = prev.startTime ? new Date(prev.startTime).toISOString() : now.toISOString();
          data.records[todayStr].items.push({
            machine: parseInt(id),
            status: 'running',
            productName: matched ? matched.name : (cleanName || '未知产品'),
            material: matched ? matched.material : (status.liveMaterial || ''),
            weight: matched ? matched.weight : 0,
            qty: matched ? (matched.qty || 1) : 1,
            time: matched ? (matched.time || 0) : 0,
            price: matched ? matched.price : 0,
            remark: (!matched && !status.liveMaterial) ? '更换材料' : '',
            autoRecord: true,
            printStartTime: startTime,
            printEndTime: null,
            _gcodeFile: curr.gcodeFile
          });
          changed = true;
          const _w3 = matched ? matched.weight : 0, _q3 = matched ? (matched.qty || 1) : 1;
          if (_w3 > 0) deductInventory(data, matched ? matched.material : (status.liveMaterial || ''), _w3 * _q3);
          console.log(`[补录] #${id} 持续运行但无未完成记录，补创建: ${cleanName || curr.gcodeFile}`);
        }
      }
    }
  }

  // 兜底扫描：检查最近3天内有无"机台已不在RUNNING但记录未关闭"的情况
  const finishedStates = new Set(['FINISH', 'IDLE', 'FAILED', 'ERROR']);
  for (let daysAgo = 0; daysAgo <= 3; daysAgo++) {
    const d = new Date(now); d.setDate(d.getDate() - daysAgo);
    const dateStr = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
    if (!data.records[dateStr]) continue;
    for (const it of data.records[dateStr].items) {
      if (!it.autoRecord || it.printEndTime) continue;
      const ps = printerStatus[it.machine];
      // 运行中记录材料为空：从设备数据回填
      if (ps && ps.connected && ps.gcodeState === 'RUNNING' && !it.material && ps.liveMaterial) {
        it.material = ps.liveMaterial;
        changed = true;
        console.log(`[材料回填] #${it.machine} ${dateStr} 材料从设备获取: ${ps.liveMaterial}`);
      }
      // 正在打印中：实时更新已用时长，使前端显示动态耗时
      if (ps && ps.connected && ps.gcodeState === 'RUNNING' && it.printStartTime) {
        const elapsed = (Date.now() - new Date(it.printStartTime).getTime()) / 3600000;
        const newTime = Math.round(elapsed * 10) / 10;
        if (newTime !== it.time) {
          it.time = newTime;
          changed = true;
        }
      }
      if (ps && ps.connected && finishedStates.has(ps.gcodeState)) {
        it.printEndTime = now.toISOString();
        const elapsed = (Date.now() - new Date(it.printStartTime).getTime()) / 3600000;
        it.time = Math.round(elapsed * 10) / 10;
        it.remark = (it.remark ? it.remark + ' ' : '') + '(兜底结算)';
        changed = true;
        console.log(`[兜底] #${it.machine} ${dateStr} 记录未关闭，当前状态 ${ps.gcodeState}，自动结算耗时 ${it.time}h`);
      }
    }
  }

  if (changed) saveData(data);
}

function encodeMqttRemainingLength(len) {
  const bytes = [];
  do {
    let b = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) b |= 128;
    bytes.push(b);
  } while (len > 0);
  return Buffer.from(bytes);
}

function buildMqttConnect(clientId, username, password) {
  const protocolName = Buffer.from([0x00, 0x04, 0x4D, 0x51, 0x54, 0x54]);
  const protocolLevel = Buffer.from([0x04]);
  const flags = Buffer.from([0xC2]);
  const keepAlive = Buffer.from([0x00, 0x3C]);

  const cBuf = Buffer.from(clientId, 'utf8');
  const uBuf = Buffer.from(username, 'utf8');
  const pBuf = Buffer.from(password, 'utf8');

  const payload = Buffer.concat([
    Buffer.from([cBuf.length >> 8, cBuf.length & 0xFF]), cBuf,
    Buffer.from([uBuf.length >> 8, uBuf.length & 0xFF]), uBuf,
    Buffer.from([pBuf.length >> 8, pBuf.length & 0xFF]), pBuf,
  ]);

  const varHeader = Buffer.concat([protocolName, protocolLevel, flags, keepAlive]);
  const remaining = varHeader.length + payload.length;
  return Buffer.concat([Buffer.from([0x10]), encodeMqttRemainingLength(remaining), varHeader, payload]);
}

function buildMqttSubscribe(packetId, topic) {
  const topicBuf = Buffer.from(topic, 'utf8');
  const payload = Buffer.concat([
    Buffer.from([packetId >> 8, packetId & 0xFF]),
    Buffer.from([topicBuf.length >> 8, topicBuf.length & 0xFF]), topicBuf,
    Buffer.from([0x00])
  ]);
  return Buffer.concat([Buffer.from([0x82]), encodeMqttRemainingLength(payload.length), payload]);
}

function buildMqttPublish(topic, message) {
  const topicBuf = Buffer.from(topic, 'utf8');
  const msgBuf = Buffer.from(message, 'utf8');
  const payload = Buffer.concat([
    Buffer.from([topicBuf.length >> 8, topicBuf.length & 0xFF]), topicBuf,
    msgBuf
  ]);
  return Buffer.concat([Buffer.from([0x30]), encodeMqttRemainingLength(payload.length), payload]);
}

function parseMqttPackets(buf) {
  const packets = [];
  let i = 0;
  while (i < buf.length) {
    const firstByte = buf[i];
    const type = firstByte & 0xF0;
    let mult = 1, len = 0, j = i + 1, byteCount = 0;
    if (j >= buf.length) break;
    let malformed = false;
    do {
      if (j >= buf.length) return packets; // 数据不完整，等待更多数据
      if (byteCount++ >= 4) { malformed = true; break; } // remaining length 超过 4 字节，畸形包
      const b = buf[j++];
      len += (b & 127) * mult;
      mult *= 128;
    } while (buf[j - 1] & 128);
    if (malformed) {
      // 跳过畸形包的第一个字节，继续尝试后续数据
      i++;
      continue;
    }
    if (j + len > buf.length) break;
    packets.push({ type, firstByte, data: buf.slice(j, j + len), offset: i, end: j + len });
    i = j + len;
  }
  return packets;
}

// 清理字符串中的乱码字符（替换字符 U+FFFD、孤立代理项、C0/C1控制字符）
function sanitizeString(str) {
  if (!str) return str;
  return str.replace(/[\uFFFD\uD800-\uDFFF\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
}

function connectBambuPrinter(printer) {
  const status = {
    id: printer.id,
    name: printer.name,
    connected: false,
    gcodeState: 'UNKNOWN',
    gcodeFile: '',
    printProgress: 0,
    remainingTime: 0,
    nozzleTemp: 0,
    nozzleTarget: 0,
    bedTemp: 0,
    bedTarget: 0,
    fanSpeed: 0,
    layerNum: 0,
    totalLayers: 0,
    lastUpdate: 0,
    error: '',
    liveMaterial: '',
    amsTrays: [],
    activeTrayRemain: -1,
    printError: 0
  };
  printerStatus[printer.id] = status;

  let sock = null;
  let buf = Buffer.alloc(0);
  let reconnectTimer = null;
  let pingTimer = null;
  let connected = false;

  function connect() {
    // 清除旧的重连定时器，防止 sock.destroy() 触发 close 事件后再次调度 connect()
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (sock) { try { sock.destroy(); } catch (e) {} }
    buf = Buffer.alloc(0);
    sock = tls.connect({
      host: printer.host,
      port: 8883,
      rejectUnauthorized: false,
      timeout: 10000
    });

    sock.on('secureConnect', () => {
      const clientId = 'bblp_' + printer.id + '_' + Date.now();
      sock.write(buildMqttConnect(clientId, 'bblp', printer.accessCode));
    });

    sock.on('data', (data) => {
      buf = Buffer.concat([buf, data]);
      // 防止缓冲区无限增长导致 OOM（不完整包导致 buf 永不截断的场景）
      if (buf.length > 1024 * 1024) {
        console.error(`[${printer.name}] MQTT 缓冲区超过 1MB，重置连接`);
        buf = Buffer.alloc(0);
        sock.destroy();
        return;
      }
      const packets = parseMqttPackets(buf);
      if (packets.length > 0) {
        const lastEnd = packets[packets.length - 1].end;
        buf = buf.slice(lastEnd);
      }

      for (const pkt of packets) {
        if (pkt.type === 0x20) { // CONNACK
          const rc = pkt.data[1];
          if (rc === 0) {
            connected = true;
            status.connected = true;
            status.error = '';
            console.log(`[${printer.name}] MQTT 已连接`);

            // Subscribe to report topic
            const topic = `device/${printer.serial}/report`;
            sock.write(buildMqttSubscribe(1, topic));

            // Request full status
            setTimeout(() => {
              const reqTopic = `device/${printer.serial}/request`;
              const msg = JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } });
              sock.write(buildMqttPublish(reqTopic, msg));
            }, 500);

            // Periodic pushall every 30s
            clearInterval(pingTimer);
            pingTimer = setInterval(() => {
              if (connected) {
                try {
                  // MQTT PINGREQ
                  sock.write(Buffer.from([0xC0, 0x00]));
                  // Request status update
                  const reqTopic = `device/${printer.serial}/request`;
                  const msg = JSON.stringify({ pushing: { sequence_id: String(Date.now()), command: 'pushall' } });
                  sock.write(buildMqttPublish(reqTopic, msg));
                } catch (e) {}
              }
            }, 30000);
          } else {
            status.error = '认证失败(rc=' + rc + ')';
            console.log(`[${printer.name}] 认证失败 rc=${rc}`);
          }
        }
        else if (pkt.type === 0x30) { // PUBLISH
          try {
            const topicLen = (pkt.data[0] << 8) | pkt.data[1];
            // QoS > 0 时，topic 后有2字节 Packet Identifier
            const qos = (pkt.firstByte >> 1) & 0x03;
            const payloadOffset = 2 + topicLen + (qos > 0 ? 2 : 0);
            const msgStr = pkt.data.slice(payloadOffset).toString('utf8');
            const json = JSON.parse(msgStr);
            if (json.print) {
              const p = json.print;
              if (p.gcode_state !== undefined) status.gcodeState = p.gcode_state;
              // 优先使用 subtask_name（中文显示名），其次 gcode_file
              if (p.subtask_name !== undefined) status.gcodeFile = sanitizeString(p.subtask_name);
              else if (p.gcode_file !== undefined) status.gcodeFile = sanitizeString(p.gcode_file);
              if (p.mc_percent !== undefined) status.printProgress = p.mc_percent;
              if (p.mc_remaining_time !== undefined) status.remainingTime = p.mc_remaining_time;
              if (p.nozzle_temper !== undefined) status.nozzleTemp = p.nozzle_temper;
              if (p.nozzle_target_temper !== undefined) status.nozzleTarget = p.nozzle_target_temper;
              if (p.bed_temper !== undefined) status.bedTemp = p.bed_temper;
              if (p.bed_target_temper !== undefined) status.bedTarget = p.bed_target_temper;
              if (p.big_fan1_speed !== undefined) status.fanSpeed = parseInt(p.big_fan1_speed) || 0;
              if (p.layer_num !== undefined) status.layerNum = p.layer_num;
              if (p.total_layer_num !== undefined) status.totalLayers = p.total_layer_num;
              // 从AMS/外部料盘获取当前耗材类型及余量
              if (p.ams) {
                const trayNow = p.ams.tray_now;
                // 构建所有AMS槽位信息（id, material, remain%）
                const trays = [];
                if (p.ams.ams) {
                  for (const amsUnit of p.ams.ams) {
                    if (!amsUnit.tray) continue;
                    for (const tray of amsUnit.tray) {
                      const globalIdx = parseInt(amsUnit.id) * 4 + parseInt(tray.id);
                      trays.push({
                        id: globalIdx,
                        material: tray.tray_type || '',
                        remain: tray.remain !== undefined ? parseInt(tray.remain) : -1
                      });
                    }
                  }
                }
                if (trays.length > 0) status.amsTrays = trays;
                // 确定当前活跃槽位及其余量
                if (trayNow === 255 || trayNow === '255') {
                  // 外部料盘
                  if (p.vt_tray && p.vt_tray.tray_type) status.liveMaterial = p.vt_tray.tray_type;
                  status.activeTrayRemain = -1;
                } else if (trayNow !== undefined && trayNow !== null && trayNow !== '') {
                  const idx = parseInt(trayNow);
                  if (!isNaN(idx) && p.ams.ams) {
                    const amsUnit = p.ams.ams.find(a => parseInt(a.id) === Math.floor(idx / 4));
                    if (amsUnit && amsUnit.tray) {
                      const tray = amsUnit.tray.find(t => parseInt(t.id) === (idx % 4));
                      if (tray) {
                        if (tray.tray_type) status.liveMaterial = tray.tray_type;
                        if (tray.remain !== undefined) status.activeTrayRemain = parseInt(tray.remain);
                      }
                    }
                  }
                }
              }
              if (p.vt_tray && p.vt_tray.tray_type && !status.liveMaterial) {
                status.liveMaterial = p.vt_tray.tray_type;
              }
              // 打印错误码
              if (p.print_error !== undefined) status.printError = p.print_error;
              status.lastUpdate = Date.now();
            }
          } catch (e) {}
        }
        else if (pkt.type === 0xD0) { // PINGRESP
          // OK
        }
      }
    });

    sock.on('error', (e) => {
      status.connected = false;
      status.error = e.code || e.message;
      connected = false;
    });

    sock.on('close', () => {
      status.connected = false;
      connected = false;
      clearInterval(pingTimer);
      // Reconnect after 10s
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        console.log(`[${printer.name}] 重新连接...`);
        connect();
      }, 10000);
    });

    sock.on('timeout', () => {
      status.error = '连接超时';
      sock.destroy();
    });
  }

  connect();
}

// 启动所有Bambu打印机连接
function startBambuConnections() {
  console.log('正在连接 Bambu 打印机...');
  for (const p of BAMBU_PRINTERS) {
    connectBambuPrinter(p);
  }
}

// ═══════════════════════════════════════════════════════
// FlashForge Adventurer 5M HTTP API 连接
// ═══════════════════════════════════════════════════════
const FLASHFORGE_PRINTERS = _config.flashForgePrinters || [];

// FlashForge IP 自动发现：扫描局域网找到打印机真实 IP
function discoverFlashForgeIP(printer, callback) {
  const nets = os.networkInterfaces();
  const subnets = new Set();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        const parts = net.address.split('.');
        subnets.add(parts[0] + '.' + parts[1] + '.' + parts[2]);
      }
    }
  }
  // 额外添加已知打印机子网（路由可达但本机无网卡的子网）
  subnets.add('192.168.2');
  subnets.add('192.168.3');

  const body = JSON.stringify({ serialNumber: printer.serial, checkCode: printer.checkCode });
  let found = false;
  let callbackCalled = false;

  function done(result) {
    if (callbackCalled) return;
    callbackCalled = true;
    callback(result);
  }

  // 构建所有待扫描 IP 列表
  const ips = [];
  for (const subnet of subnets) {
    for (let i = 1; i <= 254; i++) {
      ips.push(subnet + '.' + i);
    }
  }

  const MAX_CONCURRENT = 30;
  let active = 0;
  let idx = 0;
  const pendingReqs = [];

  function scanNext() {
    while (active < MAX_CONCURRENT && idx < ips.length && !found) {
      const ip = ips[idx++];
      active++;
      const req = http.request({
        hostname: ip, port: 8898, path: '/detail', method: 'POST', timeout: 3000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }, res => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          active--;
          if (found) { if (active === 0) done(true); return; }
          try {
            const j = JSON.parse(data);
            if (j.code === 0 && j.detail) {
              found = true;
              console.log(`[${printer.name}] 发现新IP: ${ip} (原: ${printer.host})`);
              printer.host = ip;
              // 中止所有剩余请求
              for (const r of pendingReqs) { try { r.destroy(); } catch(e) {} }
              done(true);
              return;
            }
          } catch (e) {}
          if (active === 0 && idx >= ips.length && !found) done(false);
          else scanNext();
        });
      });
      req.on('error', () => {
        active--;
        if (found) return;
        if (active === 0 && idx >= ips.length && !found) done(false);
        else scanNext();
      });
      req.on('timeout', () => { req.destroy(); });
      pendingReqs.push(req);
      req.write(body);
      req.end();
    }
  }

  scanNext();
}

function pollFlashForgePrinter(printer) {
  const status = {
    id: printer.id,
    name: printer.name,
    connected: false,
    gcodeState: 'UNKNOWN',
    gcodeFile: '',
    printProgress: 0,
    remainingTime: 0,
    nozzleTemp: 0,
    nozzleTarget: 0,
    bedTemp: 0,
    bedTarget: 0,
    fanSpeed: 0,
    layerNum: 0,
    totalLayers: 0,
    lastUpdate: 0,
    error: '',
    liveMaterial: ''
  };
  printerStatus[printer.id] = status;

  let failCount = 0;
  let discovering = false;
  let pollTimer = null;

  function poll() {
    const body = JSON.stringify({ serialNumber: printer.serial, checkCode: printer.checkCode });
    const req = http.request({
      hostname: printer.host,
      port: 8898,
      path: '/detail',
      method: 'POST',
      timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.code === 0 && j.detail) {
            const d = j.detail;
            failCount = 0;
            status.connected = true;
            status.error = '';
            const stateMap = { ready: 'IDLE', printing: 'RUNNING', paused: 'PAUSE', completed: 'FINISH', cancel: 'IDLE', error: 'ERROR', heating: 'RUNNING', busy: 'RUNNING', calibrate_doing: 'RUNNING' };
            status.gcodeState = stateMap[d.status] || d.status || 'UNKNOWN';
            status.gcodeFile = sanitizeString(d.printFileName || d.fileName || '');
            status.printProgress = Math.round((d.printProgress || 0) * 100);
            status.remainingTime = Math.round((d.estimatedTime || 0) / 60);
            status.nozzleTemp = d.rightTemp || d.nozzleTemp || 0;
            status.nozzleTarget = d.rightTargetTemp || d.targetNozzleTemp || 0;
            status.bedTemp = d.platTemp || 0;
            status.bedTarget = d.platTargetTemp || d.targetPlatTemp || 0;
            status.fanSpeed = d.coolingFanSpeed || 0;
            status.layerNum = d.printLayer || d.layer || 0;
            status.totalLayers = d.targetPrintLayer || d.totalLayer || 0;
            // 尝试从API获取耗材类型
            const rawMat = d.material || d.filamentType || d.rightFilamentType || d.extruderMaterial || '';
            if (rawMat) status.liveMaterial = sanitizeString(String(rawMat));
            status.lastUpdate = Date.now();
          } else {
            onFail(j.message || '未知错误');
          }
        } catch (e) {
          onFail('解析失败');
        }
      });
    });
    req.on('error', (e) => onFail(e.code || e.message));
    req.on('timeout', () => { req.destroy(); onFail('连接超时'); });
    req.write(body);
    req.end();
  }

  function onFail(msg) {
    failCount++;
    status.connected = false;
    status.error = msg;
    // 首次连续失败3次触发扫描，之后每10次重试扫描一次（约2.5分钟）
    const shouldScan = (failCount === 3) || (failCount > 3 && failCount % 10 === 0);
    if (shouldScan && !discovering) {
      triggerScan();
    }
  }

  function triggerScan() {
    if (discovering) return;
    discovering = true;
    status.error = '正在搜索新IP...';
    console.log(`[${printer.name}] 开始扫描新IP...`);
    discoverFlashForgeIP(printer, (found) => {
      discovering = false;
      if (found) {
        failCount = 0;
        poll();
      } else {
        status.error = '打印机离线，等待重试';
        console.log(`[${printer.name}] 未找到，将继续重试`);
      }
    });
  }

  // 注册手动触发入口
  scanTriggers[printer.id] = () => {
    failCount = 0;
    triggerScan();
  };

  poll();
  pollTimer = setInterval(poll, 15000);
}

function startFlashForgeConnections() {
  console.log('正在连接 FlashForge 打印机...');
  for (const p of FLASHFORGE_PRINTERS) {
    pollFlashForgePrinter(p);
  }
}

// 启动所有打印机连接
function startPrinterConnections() {
  startBambuConnections();
  startFlashForgeConnections();
}

// ═══════════════════════════════════════════════════════
// HTTP 服务器
// ═══════════════════════════════════════════════════════
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.url === '/api/data' && req.method === 'GET') {
    const data = loadData();
    data._version = dataVersion;
    res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify(data));
  }
  else if (req.url === '/api/data' && req.method === 'POST') {
    const chunks = [];
    let bodySize = 0;
    let aborted = false;
    req.on('data', chunk => {
      bodySize += chunk.length;
      if (bodySize > 10 * 1024 * 1024) {
        if (!aborted) {
          aborted = true;
          res.writeHead(413);
          res.end(JSON.stringify({error: '数据过大'}));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        const data = JSON.parse(body);
        // 输入校验：必须是对象且不能是数组
        if (typeof data !== 'object' || data === null || Array.isArray(data)) {
          res.writeHead(400);
          res.end(JSON.stringify({error: '数据格式错误，需要JSON对象'}));
          return;
        }
        // 结构校验
        if (data.settings && typeof data.settings !== 'object') {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'settings 格式无效'}));
          return;
        }
        if (data.materials && !Array.isArray(data.materials)) {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'materials 必须是数组'}));
          return;
        }
        if (data.products && !Array.isArray(data.products)) {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'products 必须是数组'}));
          return;
        }
        if (data.records && typeof data.records !== 'object') {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'records 格式无效'}));
          return;
        }
        if (data.maintenance && !Array.isArray(data.maintenance)) {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'maintenance 必须是数组'}));
          return;
        }
        if (data.inventory && (typeof data.inventory !== 'object' || Array.isArray(data.inventory))) {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'inventory 格式无效'}));
          return;
        }
        if (data.stockInLogs && !Array.isArray(data.stockInLogs)) {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'stockInLogs 必须是数组'}));
          return;
        }
        if (data.schedules && !Array.isArray(data.schedules)) {
          res.writeHead(400);
          res.end(JSON.stringify({error: 'schedules 必须是数组'}));
          return;
        }
        delete data._version;
        saveData(data);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true, version: dataVersion}));
      } catch(e) {
        res.writeHead(400);
        res.end(JSON.stringify({error: e.message}));
      }
    });
  }
  else if (req.url === '/api/version' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({version: dataVersion}));
  }
  else if (req.url === '/api/printers' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify(printerStatus));
  }
  else if (req.url.startsWith('/api/printers/') && req.url.endsWith('/rescan') && req.method === 'POST') {
    const id = parseInt(req.url.split('/')[3]);
    if (scanTriggers[id]) {
      scanTriggers[id]();
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: true, message: `#${id} 正在扫描新IP...`}));
    } else {
      res.writeHead(404, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: '该打印机不支持IP扫描'}));
    }
  }
  else if (req.url === '/api/printers/rescan-all' && req.method === 'POST') {
    const triggered = [];
    for (const [id, fn] of Object.entries(scanTriggers)) {
      if (!printerStatus[id] || !printerStatus[id].connected) { fn(); triggered.push(id); }
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({ok: true, triggered}));
  }
  else if (req.url === '/api/printers/jobs' && req.method === 'GET') {
    const jobs = {};
    for (const [id, prev] of Object.entries(printerPrevState)) {
      if (prev.gcodeState === 'RUNNING' && prev.startTime) {
        jobs[id] = { startTime: prev.startTime, gcodeFile: prev.gcodeFile };
      }
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(jobs));
  }
  else {
    fs.readFile(HTML_FILE, (err, data) => {
      if (err) { res.writeHead(500); res.end('File not found'); return; }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'});
      res.end(data);
    });
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const nets = os.networkInterfaces();
  console.log('');
  console.log('==============================================');
  console.log('  3D打印部门管理系统 - 多人协作版');
  console.log('==============================================');
  console.log('');
  console.log('  本机访问:');
  console.log(`    http://localhost:${PORT}`);
  console.log('');
  console.log('  局域网访问 (发给同事):');
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`    http://${net.address}:${PORT}`);
      }
    }
  }
  console.log('');
  console.log('  数据文件: ' + DATA_FILE);
  console.log('  多人同时访问，数据自动同步');
  console.log('  按 Ctrl+C 停止服务');
  console.log('==============================================');
  console.log('');

  // 启动时修复已有乱码数据
  repairCorruptedData(loadData());

  // 服务器启动后连接打印机
  startPrinterConnections();

  // 每10秒检查打印机状态转换，自动录入记录
  setInterval(checkPrinterTransitions, 10000);
});
