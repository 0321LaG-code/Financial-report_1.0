'use strict';
const { normOrderKey, normGoods, powerOf } = require('./rules');

/**
 * PMC 维护数据匹配
 *
 * 规则（详见 说明书.MD）：
 *   1) 订单号归一化：双方都取"第一段 4 位以上数字"作为键
 *      'YT-26416' / '26416-W50' / '(YTSC)25369-W48' -> 26416 / 26416 / 25369
 *   2) 同一订单号在 PMC 里常有多行（一个订单多个货品），用 H 列"品名"消歧：
 *      有旭货号 'YT-LEDH58-150W' 归一成 'H58-150W'，与"描述"开头做前缀匹配
 *   3) 多命中 / 零命中 -> 不静默处理，标记为待人工复核
 */

const SHEET_PRIORITY = (sheet, year) => {
  const name = String(sheet.name || '').trim();
  const y = sheet.year;
  let p;
  if (y === year && /^\d{2}年PPW/i.test(name)) p = 0;
  else if (y === year && /^\d{2}PW/i.test(name)) p = 1;
  else if (y === year) p = 2;
  else if (y === null) p = 3;
  else if (/^\d{2}年PPW/i.test(name)) p = 4;
  else p = 6;
  if (/停止更新/.test(name)) p += 10;
  return p;
};

function buildIndex(pmc, year) {
  const index = new Map();
  const sheets = [];
  for (const sheet of pmc.sheets || []) {
    const priority = SHEET_PRIORITY(sheet, year);
    sheets.push({ name: sheet.name, year: sheet.year, priority, count: sheet.count });
    for (const row of sheet.rows || []) {
      const k = normOrderKey(row.order);
      if (!k) continue;
      if (!index.has(k)) index.set(k, []);
      index.get(k).push({ ...row, sheet: sheet.name, priority });
    }
  }
  return { index, sheets };
}

/** 描述与货号的相似度打分 */
function scoreRow(row, goodsNo, qty, power) {
  const d = String(row.desc || '').toUpperCase().replace(/\s+/g, ' ').trim();
  const g = normGoods(goodsNo);
  let s = 0;
  if (g && (d === g || d.startsWith(g))) {
    s = 100;
  } else {
    const series = (g.match(/^[A-Z]+\d+[A-Z]?/) || [])[0];
    const gp = powerOf(g);
    const dp = powerOf(d);
    if (series && d.includes(series)) s = (gp && dp && gp === dp) ? 60 : 20;
    // 系列对不上时，用功率兜底（新合同里货号是 FL-SUB-150，PMC 描述是 ZG-150W）
    if (s === 0 && power) {
      const wantPower = Number(power);
      if (dp && dp === wantPower) s = 50;
    }
  }
  if (s > 0 && qty !== null && qty !== undefined && row.qty !== null && row.qty !== undefined) {
    if (Number(row.qty) === Number(qty)) s += 5;
  }
  return s;
}

/**
 * @returns {{status:'ok'|'ambiguous'|'not_found'|'goods_mismatch'|'no_key',
 *            desc:string, candidates:number, note:string, matched?:object}}
 */
function matchPmc(index, { orderNo, goodsNo, qty, power }) {
  const k = normOrderKey(orderNo);
  if (!k) {
    return { status: 'no_key', desc: '', candidates: 0, note: '订单号里找不到可用于匹配的数字编号' };
  }
  const all = index.get(k) || [];
  if (!all.length) {
    return {
      status: 'not_found', desc: '', candidates: 0,
      note: `PMC 中未找到订单号 ${orderNo}（匹配键 ${k}）`,
    };
  }

  // 同一订单号可能同时存在于多个年度表：取优先级最高的一组
  const bestPriority = Math.min(...all.map((x) => x.priority));
  const pool = all.filter((x) => x.priority === bestPriority);

  const scored = pool.map((row) => ({ row, score: scoreRow(row, goodsNo, qty, power) }));
  const maxScore = Math.max(...scored.map((x) => x.score));

  if (maxScore === 0) {
    if (pool.length === 1) {
      return {
        status: 'goods_mismatch',
        desc: pool[0].desc,
        candidates: 1,
        note: '按订单号只找到 1 行，但描述与品名对不上；已暂按该行录入，请人工确认',
        matched: pool[0],
      };
    }
    return {
      status: 'goods_mismatch',
      desc: '',
      candidates: pool.length,
      note: `订单号命中 ${pool.length} 行，但描述均与品名对不上，需人工挑选`,
    };
  }

  if (maxScore < 60) {
    const winners = scored.filter((x) => x.score === maxScore);
    // 50 分 = 系列不同、但功率在同订单内唯一命中：视为正常，只记一条说明，不标黄
    if (maxScore >= 50) {
      if (winners.length === 1) {
        return {
          status: 'ok',
          desc: winners[0].row.desc,
          candidates: 1,
          note: '按功率匹配（合同货号与 PMC 描述的系列不同）',
          matched: winners[0].row,
        };
      }
      return {
        status: 'ambiguous',
        desc: winners[0].row.desc,
        candidates: winners.length,
        note: `同订单内有 ${winners.length} 行功率相同，无法唯一确定，已取第一条，请复核`,
        matched: winners[0].row,
      };
    }
    return {
      status: 'weak',
      desc: winners[0].row.desc,
      candidates: winners.length,
      note: '仅型号系列匹配、功率/配置可能不一致，已暂按该行录入，请人工复核',
      matched: winners[0].row,
    };
  }

  const winners = scored.filter((x) => x.score === maxScore);
  const distinct = new Set(winners.map((w) => w.row.desc));
  if (winners.length > 1 && distinct.size > 1) {
    return {
      status: 'ambiguous',
      desc: winners[0].row.desc,
      candidates: winners.length,
      note: `订单号+品名命中 ${winners.length} 行不同描述，已取第一条，请人工复核`,
      matched: winners[0].row,
    };
  }

  return {
    status: 'ok',
    desc: winners[0].row.desc,
    candidates: winners.length,
    note: '',
    matched: winners[0].row,
  };
}

module.exports = { buildIndex, matchPmc, SHEET_PRIORITY };
