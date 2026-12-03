'use strict';
const { normGoods, firstToken, lensFlag, powerOf, normOrderKey } = require('./rules');

/**
 * 给财务的核价单匹配
 *
 * 两种格式：
 *   老格式：『汇总』页 +『成品型号』列
 *   新格式：一页一张成本表，没有型号列，靠页名/标题里的功率区分
 *
 * 优先级（v1.2）：
 *   ① 文件名里带本单订单号的核价单（`26366单 FL-SUB 150W...`）
 *   ② 全局型号代码精确 / 前缀
 *   ③ 功率（先在同订单的核价单里找，再全局，且只对无型号代码的新格式）
 */

function normKey(s) {
  return String(s || '').toUpperCase().replace(/[\s\u3000]+/g, '');
}

function buildIndex(pricing) {
  const index = new Map();
  const models = [];
  for (const m of pricing.models || []) {
    const model = { ...m, keys: [] };
    for (const code of m.codes || []) {
      const k = normKey(code);
      if (!k) continue;
      model.keys.push(k);
      if (!index.has(k)) index.set(k, []);
      index.get(k).push(model);
    }
    if (!model.power) {
      model.power = powerOf(m.raw || '') || powerOf((m.codes || []).join(' '));
    }
    models.push(model);
  }
  return { index, models };
}

function pickByLens(list, desc, goodsNo) {
  if (!list || !list.length) return null;
  if (list.length === 1) return list[0];
  const flag = lensFlag(`${desc || ''} ${goodsNo || ''}`);
  if (flag) {
    const hit = list.filter((m) => m.keys.some((k) => k.includes(flag)));
    if (hit.length === 1) return hit[0];
  }
  return null;
}

/** 在一组型号里按"代码精确 → 代码前缀"找 */
function findByCode(list, lookups) {
  if (!list.length) return null;
  for (const k of lookups) {
    const hit = list.filter((m) => m.keys.includes(k));
    if (hit.length) return { list: hit, key: k, kind: 'exact' };
  }
  let best = null;
  for (const m of list) {
    for (const k of m.keys) {
      if (k.length < 4) continue;
      for (const lk of lookups) {
        if (!lk) continue;
        if (lk.startsWith(k) || k.startsWith(lk)) {
          if (!best || k.length > best.key.length) best = { m, key: k };
        }
      }
    }
  }
  if (best) return { list: [best.m], key: best.key, kind: 'prefix' };
  return null;
}

/**
 * @returns {{status:'ok'|'ambiguous'|'not_found', model?:object, key?:string, note:string}}
 */
function matchPricing(idx, { goodsNo, desc, power, orderNo, strictOrder }) {
  const g = normKey(normGoods(goodsNo));
  const t = normKey(firstToken(desc));
  const lookups = [g, t, normKey(goodsNo)].filter(Boolean);

  const core = normOrderKey(orderNo || '');
  const sameFile = core
    ? idx.models.filter((m) => String(m.file || '').replace(/[\s\u3000]+/g, '').includes(core))
    : [];

  // ① 先在本单的核价单里找 → ② 再全局找
  let hit = findByCode(sameFile, lookups);
  if (!hit) hit = findByCode(idx.models, lookups);

  if (hit) {
    const picked = pickByLens(hit.list, desc, goodsNo);
    if (picked) {
      return {
        status: 'ok', model: picked, key: hit.key,
        note: hit.kind === 'prefix' ? `按前缀『${hit.key}』匹配` : '',
      };
    }
    return {
      status: 'ambiguous', key: hit.key,
      note: `核价单里型号 ${hit.key} 同时存在带/无透镜两版，且描述无法判断，需人工选择`,
    };
  }

  // ③ 功率兜底
  const p = Number(power) || powerOf(goodsNo) || powerOf(t);
  if (p) {
    let cands = sameFile.filter((m) => Number(m.power) === p);
    if (!cands.length && !strictOrder) {
      // 批里只有一个订单时，允许按功率全局兜底；批量导入时不允许，避免串单
      cands = idx.models.filter((m) => m.code_less && Number(m.power) === p);
    }
    if (cands.length === 1) {
      return {
        status: 'ok', model: cands[0], key: `${p}W`,
        note: '按功率匹配（该核价单没有型号代码）',
      };
    }
    if (cands.length > 1) {
      return {
        status: 'ambiguous', key: `${p}W`,
        note: `有 ${cands.length} 个 ${p}W 型号（${cands.map((m) => m.raw || m.sheet).join(' / ')}），无法唯一确定`,
      };
    }
  }

  const samePathModels = p ? idx.models.filter((m) => Number(m.power) === p) : [];
  const hint = samePathModels.length
    ? `（另有 ${samePathModels.length} 个 ${p}W 型号，但文件名未带本单订单号，未采用）`
    : '';
  return {
    status: 'not_found', key: '',
    note: `核价单里没有与品名『${goodsNo || '-'}』/ 描述首段『${t || '-'}』/ 功率 ${p || '-'}W 对应的型号${hint}`,
  };
}

module.exports = { buildIndex, matchPricing, normKey };
