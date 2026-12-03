'use strict';
const { text, key, num, date } = require('./cells');
const { powerOf } = require('./rules');

/**
 * 业务下单合同解析
 *
 * 兼容两套模板：
 *   旧版：有旭定单号 / 有旭货号 / 跟单 SKY / 价格
 *   新版：工厂订单号 / 工厂货号 / 业务 / 宽压低P+WMX价格（元） / 数量（套）
 * 全部按"标签 / 表头文字"定位，不写死行号。
 */

const STOP_WORDS = new Set([
  '备品说明', '包装说明', '其他特殊说明', '特殊说明', '改进项目', '备注说明',
  '彩盒刀模费', '共计',
]);

const LABELS = {
  customerCode: { alts: ['客户代码'], rows: 24 },
  orderNo: { alts: ['有旭定单号', '有旭订单号', '工厂订单号', '定单号'], rows: 24 },
  orderDate: { alts: ['下单日期', '接单日期'], rows: 24 },
  deliveryDate: { alts: ['交货日期'], rows: 24 },
  follower: { alts: ['跟单', '业务'], rows: 12 },
  supplier: { alts: ['供应商'], rows: 12 },
  customerName: { alts: ['客户名称', '客户全称', '需方名称'], rows: 12 },
};

/** 在网格前 limit 行内查找标签，返回 {r, c}（0 基） */
function findLabel(grid, spec) {
  const maxR = Math.min(grid.length, spec.rows || 24);
  for (let r = 0; r < maxR; r++) {
    const row = grid[r] || [];
    for (let c = 0; c < row.length; c++) {
      const t = text(row[c]);
      if (!t) continue;
      for (const alt of spec.alts) {
        if (t.includes(alt)) return { r, c, label: alt, raw: t };
      }
    }
  }
  return null;
}

/** 标签右侧/同格取值 */
function valueOf(grid, hit) {
  if (!hit) return '';
  const { r, c, label, raw } = hit;
  const rest = raw
    .slice(raw.indexOf(label) + label.length)
    .replace(/^[\s:：\-—_]+/, '')
    .trim();
  if (rest) return rest;
  const row = grid[r] || [];
  for (let k = c + 1; k <= c + 4 && k < row.length; k++) {
    const t = text(row[k]);
    if (t) return t;
  }
  return '';
}

/** 兼容日期序列号（46318 -> 2026-10-23） */
function toDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\d{5}$/.test(s)) return date({ v: Number(s) });
  return date({ v: s });
}


/**
 * 客户全称。
 * 旧模板 A1 就是客户；新模板 A1 是"宁波瑞耀光电科技有限公司"（也就是我们自己），
 * 这时返回空，由上层用 PMC 的"客户"字段兜底。
 */
function findCustomerName(grid) {
  const explicit = findLabel(grid, LABELS.customerName);
  if (explicit) {
    const v = valueOf(grid, explicit);
    if (v) return { name: v, source: 'contract-label' };
  }
  const a1 = text((grid[0] || [])[0]);
  if (!a1) return { name: '', source: 'none' };

  const supplier = valueOf(grid, findLabel(grid, LABELS.supplier));
  const looksLikeSupplier = (supplier && a1 && (a1 === supplier || a1.includes(supplier.slice(0, 4))))
    || /瑞耀/.test(a1);

  if (looksLikeSupplier) return { name: '', source: 'supplier-detected' };
  return { name: a1, source: 'contract-a1' };
}

function parseContract(data) {
  const grid = data.grid || [];

  const code = valueOf(grid, findLabel(grid, LABELS.customerCode));
  const orderNo = valueOf(grid, findLabel(grid, LABELS.orderNo));
  const orderDate = toDate(valueOf(grid, findLabel(grid, LABELS.orderDate)));
  const deliveryDate = toDate(valueOf(grid, findLabel(grid, LABELS.deliveryDate)));
  const follower = valueOf(grid, findLabel(grid, LABELS.follower));
  const customer = findCustomerName(grid);

  const info = {
    customerFullName: customer.name,
    customerSource: customer.source,
    customerCode: String(code || '').replace(/[\s:：]/g, ''),
    orderNo: String(orderNo || '').replace(/[\s:：]/g, ''),
    orderDate,
    deliveryDate,
    follower: String(follower || '').replace(/[\s:：]/g, ''),
    sheet: data.sheet,
    products: [],
  };

  // ---- 货品表头行 ----
  let headerRow = -1;
  let cols = {};
  for (let r = 0; r < Math.min(grid.length, 60); r++) {
    const row = grid[r] || [];
    const map = {};
    for (let c = 0; c < row.length; c++) {
      const k = key(row[c]);
      if (!k) continue;
      if (k.includes('客人货号') || k.includes('客户货号')) map.customerGoodsNo = c;
      else if (k.includes('货号')) map.goodsNo = c;
      else if (k.startsWith('数量')) map.qty = c;
      else if (k.includes('总价')) map.total = c;
      else if (k.includes('价格') || k === '单价') map.price = c;
      else if (k.includes('系列')) map.series = c;
      else if (k.startsWith('功率')) map.power = c;
      else if (k.includes('描述')) map.desc = c;
    }
    if (map.goodsNo !== undefined && map.qty !== undefined) {
      headerRow = r;
      cols = map;
      break;
    }
  }
  if (headerRow < 0) {
    return { ...info, error: '合同里找不到『货号』+『数量』表头行' };
  }

  let lastSeries = '';
  for (let r = headerRow + 1; r < Math.min(grid.length, headerRow + 200); r++) {
    const row = grid[r] || [];
    const firstCols = [0, 1, 2, 3].map((c) => key(row[c]));
    if (firstCols.some((k) => k.startsWith('共计'))) break;
    if (firstCols.some((k) => STOP_WORDS.has(k))) break;

    const goodsNo = text(row[cols.goodsNo]);
    const series = cols.series !== undefined ? text(row[cols.series]) : '';
    if (series) lastSeries = series;
    if (!goodsNo) continue;

    const powerCell = cols.power !== undefined ? text(row[cols.power]) : '';
    info.products.push({
      series: series || lastSeries,
      goodsNo,
      customerGoodsNo: cols.customerGoodsNo !== undefined ? text(row[cols.customerGoodsNo]) : '',
      qty: cols.qty !== undefined ? num(row[cols.qty]) : null,
      price: cols.price !== undefined ? num(row[cols.price]) : null,
      power: powerOf(powerCell) || powerOf(goodsNo),
      desc: cols.desc !== undefined ? text(row[cols.desc]) : '',
      sourceRow: r + 1,
    });
  }

  return info;
}

module.exports = { parseContract };
