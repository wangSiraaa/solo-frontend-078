// 进程拉起后动态铺就县域台区、配变与上百种抢修备件。
// 不写入任何文件：所有种子数据在内存中由确定性伪随机数生成，保证测试可复现，
// 同时让代码库不包含任何构建/生成产物。

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PART_CATEGORIES = [
  { key: 'insulator', label: '绝缘子', unit: '只', specs: ['XP-70', 'XP-100', 'PS-15', 'FXBW-10/70'] },
  { key: 'fuse', label: '熔断器', unit: '组', specs: ['RW12-15/100', 'RW11-10/100', 'PRW-12', 'RN2-10'] },
  { key: 'switch', label: '开关设备', unit: '台', specs: ['ZW32-12', 'FZW28-12', 'GW9-12'] },
  { key: 'conductor', label: '导线线缆', unit: '米', specs: ['JKLYJ-120', 'JKLYJ-240', 'LGJ-95'] },
  { key: 'fitting', label: '金具铁件', unit: '套', specs: ['NLL-2', 'Q-7', 'W-7A'] },
  { key: 'arrester', label: '避雷器', unit: '只', specs: ['HY5WS-17/50', 'YH5WZ-17/45'] },
  { key: 'transformer', label: '配变附件', unit: '套', specs: ['S13-400附件', 'S11-200附件', '呼吸器', '油位计'] },
  { key: 'meter', label: '计量装置', unit: '只', specs: ['三相四线表', '互感器', '集中器'] },
];

const TRANSFORMER_MODELS = ['S11-100/10', 'S13-200/10', 'S13-315/10', 'S11-400/10', 'S13-630/10', 'S20-800/10'];
const CAPACITIES = [100, 200, 315, 400, 630, 800];
const TOWNS = ['青石镇', '白岩乡', '龙潭镇', '松岭乡', '河湾镇', '竹溪乡', '枫林镇', '石桥乡'];
const URGENCIES = ['low', 'normal', 'high', 'critical'];
const STATUSES = ['reported', 'dispatched', 'repairing', 'restored'];

function makeParts(rnd) {
  const parts = [];
  let idx = 0;
  for (const cat of PART_CATEGORIES) {
    const n = 15; // 8 类 × 15 = 120 种，超过“上百种”
    for (let i = 0; i < n; i++) {
      idx += 1;
      const spec = cat.specs[i % cat.specs.length];
      parts.push({
        id: `P-${String(idx).padStart(3, '0')}`,
        code: `${cat.key.toUpperCase()}-${String(i + 1).padStart(2, '0')}`,
        name: `${cat.label} ${spec}`,
        kind: cat.key,
        categoryLabel: cat.label,
        unit: cat.unit,
        spec,
      });
    }
  }
  // 稳定锚点：物资领用端测试用的两类关键备件
  const insulator = parts.find((p) => p.kind === 'insulator');
  const fuse = parts.find((p) => p.kind === 'fuse');
  insulator.key = 'insulator-primary';
  fuse.key = 'fuse-primary';
  return { parts, insulatorId: insulator.id, fuseId: fuse.id };
}

function makeStations(rnd) {
  const substations = [];
  const stations = [];
  let sid = 0;
  for (let s = 0; s < 8; s++) {
    const substationId = `SUB-${String(s + 1).padStart(2, '0')}`;
    const town = TOWNS[s % TOWNS.length];
    substations.push({
      id: substationId,
      name: `${town}${s + 1}号110kV变电站`,
      town,
    });
    const members = [];
    for (let k = 0; k < 4; k++) {
      sid += 1;
      const cap = CAPACITIES[(s + k) % CAPACITIES.length];
      const station = {
        id: `ST-${String(sid).padStart(3, '0')}`,
        name: `${town}${['东','西','南','北'][k]}台区`,
        substationId,
        town,
        transformer: {
          model: TRANSFORMER_MODELS[(s + k) % TRANSFORMER_MODELS.length],
          capacityKva: cap,
          voltageKv: 10,
        },
        repairOrderActive: !(s === 2 && k === 0), // 至少一处抢修令关闭，供裁定演示
        warehouse: {
          id: `WH-${String(sid).padStart(3, '0')}`,
          name: `${town}${['东','西','南','北'][k]}分库`,
          stock: {},
          safetyStock: {},
        },
        neighbors: [], // 稍后填充
      };
      members.push(station);
      stations.push(station);
    }
    // 同站内互为邻近台区
    for (const m of members) {
      m.neighbors = members.filter((x) => x.id !== m.id).map((x) => x.id);
    }
  }
  return { substations, stations };
}

function fillWarehouseStock(stations, parts, rnd) {
  for (const st of stations) {
    for (const p of parts) {
      // 并非每个分库都常备全部备件；用确定性随机给 0..18 的库存
      const has = rnd() > 0.18;
      const qty = has ? Math.floor(rnd() * 18) + 1 : 0;
      st.warehouse.stock[p.id] = qty;
      st.warehouse.safetyStock[p.id] = Math.floor(rnd() * 3); // 0..2
    }
  }
  // 构造一个“分库库存归零”的确定场景：首个台区的绝缘子与熔断器清零
  const first = stations[0];
  const insId = parts.find((p) => p.kind === 'insulator').id;
  const fuseId = parts.find((p) => p.kind === 'fuse').id;
  first.warehouse.stock[insId] = 0;
  first.warehouse.stock[fuseId] = 0;
  // 其邻近台区保持有货，便于“邻近抢修令有效且备件够用 → 正常出库”
  for (const nid of first.neighbors) {
    const nb = stations.find((s) => s.id === nid);
    nb.warehouse.stock[insId] = Math.max(nb.warehouse.stock[insId], 12);
    nb.warehouse.stock[fuseId] = Math.max(nb.warehouse.stock[fuseId], 8);
    nb.warehouse.safetyStock[insId] = 0;
    nb.warehouse.safetyStock[fuseId] = 0;
    nb.repairOrderActive = true;
  }
}

function makeTodayTable(stations, rnd) {
  // 当日台区抢修表：只含当日需要处置的台区，体积可控。
  const rows = [];
  const count = Math.min(stations.length, 14);
  for (let i = 0; i < count; i++) {
    const st = stations[(i * 2) % stations.length];
    const urgency = URGENCIES[(i + 1) % URGENCIES.length];
    const status = STATUSES[i % STATUSES.length];
    const hour = 6 + (i % 12);
    rows.push({
      stationId: st.id,
      stationName: st.name,
      substationName: st.substationId,
      town: st.town,
      transformer: st.transformer,
      urgency,
      status,
      reportedAt: `2026-12-11T${String(hour).padStart(2, '0')}:${String((i * 7) % 60).padStart(2, '0')}:00+08:00`,
      restored: status === 'restored',
    });
  }
  return rows;
}

export function buildSeed(seed = 0x5eed1234) {
  const rnd = mulberry32(seed);
  const { parts, insulatorId, fuseId } = makeParts(rnd);
  const { substations, stations } = makeStations(rnd);
  fillWarehouseStock(stations, parts, rnd);
  const todayTable = makeTodayTable(stations, rnd);

  const partsById = new Map(parts.map((p) => [p.id, p]));
  const stationsById = new Map(stations.map((s) => [s.id, s]));

  return {
    seed,
    parts,
    partsById,
    insulatorId,
    fuseId,
    substations,
    stations,
    stationsById,
    todayTable,
  };
}
