'use strict';
const {
  classifyDomestic, stripSeries, baseModel, normGoods,
} = require('./rules');
const { matchPmc } = require('./pmc');
const { matchPricing } = require('./pricing');
const { yearOf } = require('./cells');

/** 模板里没有取到公式时的兜底（按第 2 行写，随后整体平移） */
const DEFAULT_FORMULAS = {
  K: '=R2/J2',
  L: '=_xlfn.IFS(K2<0,"D",K2>0.5,"A5",K2>0.4,"A4",K2>0.3,"A3",K2>0.2,"B2",K2>0.1,"B1",K2>0,"C")',
  N: '=I2*J2',
  P: '=Q2/J2',
  R: '=J2-Q2-V2-Q2*0.014-(J2-Q2)/1.13*0.13*1.06',
  S: '=R2*I2',
  U: '=Q2*I2',
};

/** 公式行号平移，跳过字符串常量 */
function shiftFormula(formula, fromRow, toRow) {
  if (typeof formula !== 'string' || !formula.startsWith('=')) return formula;
  return String(formula)
    .split(/("(?:[^"]|"")*")/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(/(\$?[A-Z]{1,2})(\$?)(\d+)\b/g, (m, col, abs, rowStr) => {
        return Number(rowStr) === fromRow ? `${col}${abs}${toRow}` : m;
      });
    })
    .join('');
}

const cellText = (v) => ({ t: 's', v: v === null || v === undefined ? '' : String(v) });
const cellNum = (v) => (v === null || v === undefined ? { t: 's', v: '' } : { t: 'n', v: Number(v) });
const cellDate = (v) => ({ t: 'd', v });
const cellFormula = (v) => ({ t: 'f', v });

const SEVERITY = { ok: 0, info: 1, warn: 2, error: 3 };
const worse = (a, b) => (SEVERITY[a] >= SEVERITY[b] ? a : b);

/** 去重键用的规范化：去空白 + 大写 */
const keyPart = (s) => String(s === null || s === undefined ? '' : s).replace(/[\s\u3000]+/g, '').toUpperCase();
const dedupeKey = (orderNo, goodsNo) => `${keyPart(orderNo)}|${keyPart(goodsNo)}`;

/** 在一组已存在的行里挑最匹配的那条 */
function pickExisting(list, product) {
  if (!list || !list.length) return null;
  if (list.length === 1) return list[0];
  const price = product.price === null || product.price === undefined ? null : Number(product.price);
  if (price !== null) {
    const samePrice = list.find((r) => r.J !== null && Math.abs(Number(r.J) - price) < 0.001);
    if (samePrice) return samePrice;
  }
  const withBlank = list.find((r) => !r.G || !r.X || r.Q === null || r.V === null);
  return withBlank || list[0];
}

/** 匹配 PMC / 核价单，算出 G / X / Q / V */
function resolveRow(order, p, pmcIdx, priceIdx, singleOrder) {
  const issues = [];
  const pQty = p.qty === null || p.qty === undefined ? null : Number(p.qty);
  const pPrice = p.price === null || p.price === undefined ? null : Number(p.price);

  if (!p.goodsNo) issues.push({ level: 'error', col: 'H', msg: '合同缺『货号』（品名）' });
  if (pQty === null) issues.push({ level: 'error', col: 'I', msg: '合同缺『数量』' });
  if (pPrice === null) issues.push({ level: 'error', col: 'J', msg: '合同缺『价格』（单价）' });

  const pmc = matchPmc(pmcIdx.index, {
    orderNo: order.orderNo, goodsNo: p.goodsNo, qty: pQty, power: p.power,
  });
  if (pmc.status !== 'ok') {
    issues.push({ level: 'warn', col: 'G', msg: `PMC匹配：${pmc.note}` });
  } else if (pmc.note) {
    issues.push({ level: 'info', col: 'G', msg: `PMC匹配：${pmc.note}` });
  }

  const price = matchPricing(priceIdx, {
    goodsNo: p.goodsNo, desc: pmc.desc, power: p.power,
    orderNo: order.orderNo, strictOrder: !singleOrder,
  });
  if (price.status !== 'ok') {
    issues.push({ level: 'warn', col: 'Q', msg: `核价单匹配：${price.note}` });
  } else {
    const where = price.model.file || price.model.sheet || '';
    issues.push({
      level: 'info', col: 'Q',
      msg: `核价单：${where}${price.key ? ' · ' + price.key : ''}${price.note ? '（' + price.note + '）' : ''}`,
    });
  }

  let remark = baseModel(pmc.desc);
  if (!remark && p.goodsNo) remark = baseModel(normGoods(p.goodsNo));

  return {
    g: pmc.desc || '',
    x: remark || '',
    q: price.status === 'ok' ? price.model.material : null,
    v: price.status === 'ok' ? price.model.assembly : null,
    pmc,
    price,
    issues,
    qty: pQty,
    priceValue: pPrice,
  };
}

/**
 * 生成一个批次里所有年度页的写入计划 + 复核报告
 */
function buildPlans({ orders, base, pmcIdx, priceIdx, mode = 'append', singleOrder = false }) {
  const errors = [];
  const warnings = [];
  const reportRows = [];
  const plans = [];
  const logEntries = [];
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false });

  // ---------- 1. 过滤无效订单 ----------
  const valid = [];
  for (const o of orders) {
    if (o.error) { errors.push(`${o.sourceFile}：${o.error}`); continue; }
    if (!o.orderNo) { errors.push(`${o.sourceFile}：没有取到『订单号』，已跳过`); continue; }
    if (!o.orderDate) { errors.push(`${o.sourceFile}：没有取到『下单日期』，已跳过`); continue; }
    if (!o.products || !o.products.length) { errors.push(`${o.sourceFile}：没有解析到货品行，已跳过`); continue; }
    valid.push(o);
  }
  if (!valid.length) {
    return { errors, warnings, plans: null, report: null, logEntries: [] };
  }

  // ---------- 2. 按年度分组 ----------
  const byYear = new Map();
  for (const o of valid) {
    const y = yearOf(o.orderDate);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(o);
  }

  // ---------- 3. 逐年度生成计划 ----------
  for (const [year, list] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
    const sheetName = `${year}年`;
    const sheet = (base.sheets || []).find((s) => s.name.trim() === sheetName);
    if (!sheet) {
      errors.push(`汇总表里没有『${sheetName}』工作表，本年度 ${list.length} 个订单未写入`);
      continue;
    }
    const badHeaders = Object.entries(sheet.headerMap || {})
      .filter(([, v]) => !v.ok)
      .map(([col, v]) => `${col}列应为『${v.want}』，实际是『${v.got}』`);
    if (badHeaders.length) {
      errors.push(`工作表『${sheetName}』表头与模板不一致：${badHeaders.join('；')}，本年度已跳过`);
      continue;
    }

    const existingMap = new Map();
    for (const r of sheet.rows || []) {
      const k = dedupeKey(r.B, r.H);
      if (!existingMap.has(k)) existingMap.set(k, []);
      existingMap.get(k).push(r);
    }
    const seen = new Set();
    const appendRows = [];
    const orderBlocks = [];
    const fills = [];
    const startRow = mode === 'generate' ? 2 : sheet.lastDataRow + 1;
    const exemplarRow = sheet.exemplarRow || 2;

    list.sort((a, b) => {
      if (a.orderDate !== b.orderDate) return a.orderDate < b.orderDate ? -1 : 1;
      return String(a.orderNo) < String(b.orderNo) ? -1 : 1;
    });

    for (const order of list) {
      const before = appendRows.length;

      for (const p of order.products) {
        const key = dedupeKey(order.orderNo, p.goodsNo);

        if (seen.has(key)) {
          reportRows.push({
            row: '-', action: 'skip', orderNo: order.orderNo, goodsNo: p.goodsNo,
            desc: '', qty: p.qty, price: p.price, material: null, assembly: null,
            status: 'info',
            issues: [{ level: 'info', col: 'H', msg: '批次内重复（同一订单同一货号出现多次），已跳过' }],
            filled: [], pending: [], diff: [], sourceFile: order.sourceFile, pricingFile: '',
          });
          logEntries.push([stamp, '跳过', order.orderNo, p.goodsNo, order.sourceFile, '', '批次内重复']);
          continue;
        }
        seen.add(key);

        const res = resolveRow(order, p, pmcIdx, priceIdx, singleOrder);
        const customerName = order.customerName
          || (res.pmc.matched && res.pmc.matched.customer)
          || '';
        const domestic = classifyDomestic(customerName);
        const ex = pickExisting(existingMap.get(key) || [], p);

        // ---------- 已存在：补齐 / 差异 / 跳过 ----------
        if (ex) {
          const cells = {};
          const filled = [];
          const resetStyle = [];

          if (!ex.G && res.g) { cells.G = cellText(res.g); filled.push('G'); resetStyle.push('G'); }
          if (!ex.X && res.x) { cells.X = cellText(res.x); filled.push('X'); resetStyle.push('X'); }
          if ((ex.Q === null || ex.Q === undefined) && res.q !== null) {
            cells.Q = cellNum(res.q); filled.push('Q'); resetStyle.push('Q');
          }
          if ((ex.V === null || ex.V === undefined) && res.v !== null) {
            cells.V = cellNum(res.v); filled.push('V'); resetStyle.push('V');
          }

          const pending = [];
          if (!ex.G && !cells.G) pending.push('G');
          if (!ex.X && !cells.X && !cells.G) pending.push('X');
          if ((ex.Q === null || ex.Q === undefined) && !cells.Q) pending.push('Q');
          if ((ex.V === null || ex.V === undefined) && !cells.V) pending.push('V');

          const diff = [];
          if (res.priceValue !== null && ex.J !== null && Math.abs(Number(ex.J) - res.priceValue) > 0.001) {
            diff.push(`单价：表内 ${ex.J} / 合同 ${res.priceValue}`);
          }
          if (res.qty !== null && ex.I !== null && Math.abs(Number(ex.I) - res.qty) > 0.001) {
            diff.push(`数量：表内 ${ex.I} / 合同 ${res.qty}`);
          }

          const issues = [];
          if (filled.length) {
            issues.push({ level: 'info', col: filled[0], msg: `已补齐：${filled.join('、')}` });
          }
          if (pending.length) {
            const col = (pending[0] === 'Q' || pending[0] === 'V') ? 'Q' : 'G';
            issues.push({ level: 'info', col, msg: `仍缺：${pending.join('、')}（本次仍无数据来源）` });
          }
          if (diff.length) {
            issues.push({ level: 'warn', col: 'J', msg: `与表中不一致（未修改）：${diff.join('；')}` });
          }

          if (filled.length || pending.length || diff.length) {
            fills.push({ row: ex.row, cells, resetStyle });
          }

          const action = filled.length ? 'fill' : (diff.length ? 'diff' : 'skip');
          reportRows.push({
            row: ex.row, action,
            orderNo: order.orderNo, goodsNo: p.goodsNo,
            desc: ex.G || res.g || '',
            qty: res.qty, price: res.priceValue,
            material: cells.Q !== undefined ? res.q : ex.Q,
            assembly: cells.V !== undefined ? res.v : ex.V,
            status: diff.length ? 'warn' : (pending.length ? 'info' : 'ok'),
            issues, filled, pending, diff,
            sourceFile: order.sourceFile,
            pricingFile: res.price.model ? (res.price.model.file || '') : '',
          });
          logEntries.push([
            stamp, action === 'fill' ? '补齐' : (action === 'diff' ? '差异' : '跳过'),
            order.orderNo, p.goodsNo, order.sourceFile,
            filled.join('、'),
            diff.length ? diff.join('；') : (pending.length ? `仍缺 ${pending.join('、')}` : ''),
          ]);
          continue;
        }

        // ---------- 不存在：新增 ----------
        if (!domestic) {
          res.issues.push({ level: 'warn', col: 'F', msg: '客户简称为空，无法判断内销/外销' });
        }
        const rowNo = startRow + appendRows.length;
        const cells = {};
        cells.B = cellText(order.orderNo);
        cells.C = cellText(order.follower || '');
        cells.D = cellText(customerName);
        cells.E = cellText(order.customerCode || '');
        cells.F = cellText(domestic);
        cells.G = cellText(res.g || '');
        cells.H = cellText(p.goodsNo);
        cells.I = cellNum(res.qty);
        cells.J = cellNum(res.priceValue);
        cells.Q = cellNum(res.q);
        cells.V = cellNum(res.v);
        cells.W = cellText(stripSeries(p.series));
        cells.X = cellText(res.x || '');

        for (const col of ['K', 'L', 'N', 'P', 'R', 'S', 'U']) {
          const tpl = (sheet.formulas && sheet.formulas[col]) || DEFAULT_FORMULAS[col];
          if (tpl) cells[col] = cellFormula(shiftFormula(tpl, exemplarRow, rowNo));
        }

        const highlight = {};
        const notes = [];
        if (!res.g) {
          highlight.G = 'warn';
          notes.push({ col: 'G', text: '待补（PMC）\n下次维护时补上 PMC 数据会自动回填' });
        }
        if (res.q === null) {
          highlight.Q = 'warn';
          highlight.V = 'warn';
          notes.push({ col: 'Q', text: '待补（核价单）\n下次维护时补上核价单会自动回填' });
        }
        if (res.qty === null) highlight.I = 'error';
        if (res.priceValue === null) highlight.J = 'error';
        if (!p.goodsNo) highlight.H = 'error';

        const pending = [];
        if (!res.g) pending.push('G');
        if (!res.x) pending.push('X');
        if (res.q === null) pending.push('Q', 'V');

        appendRows.push({ cells, highlight, notes });

        const status = res.issues.reduce((acc, it) => (it.level === 'info' ? acc : worse(acc, it.level)), 'ok');
        reportRows.push({
          row: rowNo, action: 'new',
          orderNo: order.orderNo, goodsNo: p.goodsNo, desc: res.g || '',
          qty: res.qty, price: res.priceValue, material: res.q, assembly: res.v,
          status, issues: res.issues, filled: [], pending, diff: [],
          sourceFile: order.sourceFile,
          pricingFile: res.price.model ? (res.price.model.file || '') : '',
        });
        logEntries.push([stamp, '新增', order.orderNo, p.goodsNo, order.sourceFile, '', '成功']);
      }

      const after = appendRows.length;
      if (after > before) {
        orderBlocks.push({ order, first: before, last: after - 1 });
      }
    }

    // ---------- 4. A / M / O / T + 合并 ----------
    const merges = [];
    for (const blk of orderBlocks) {
      const firstRow = startRow + blk.first;
      const lastRow = startRow + blk.last;
      const rowObj = appendRows[blk.first];

      rowObj.cells.A = cellDate(blk.order.orderDate);
      rowObj.cells.O = cellFormula(lastRow > firstRow ? `=SUM(N${firstRow}:N${lastRow})` : `=N${firstRow}`);
      rowObj.cells.T = cellFormula(lastRow > firstRow ? `=SUM(S${firstRow}:S${lastRow})` : `=S${firstRow}`);
      rowObj.cells.M = cellFormula(`=T${firstRow}/O${firstRow}`);

      if (lastRow > firstRow) {
        merges.push(`A${firstRow}:A${lastRow}`, `M${firstRow}:M${lastRow}`,
          `O${firstRow}:O${lastRow}`, `T${firstRow}:T${lastRow}`);
      }
    }

    const appendCount = appendRows.length;
    const endRow = appendCount ? startRow + appendCount - 1 : startRow - 1;
    const footerRows = sheet.footerRows || [];
    const clearTo = mode === 'generate'
      ? (footerRows.length ? footerRows[0] - 1 : Math.max(sheet.lastDataRow, 2))
      : startRow;

    plans.push({
      sheetName: sheet.name,
      mode,
      startRow,
      lastDataRow: sheet.lastDataRow,
      footerRows,
      subtotalEnd: sheet.subtotalEnd,
      exemplarRow,
      clearFrom: mode === 'generate' ? 2 : startRow,
      clearTo,
      appendRows,
      merges,
      fills,
      autoFilter: appendCount ? `A1:AK${endRow}` : (sheet.autoFilter || ''),
    });

    if (appendCount) warnings.push(`${sheetName}：新增 ${appendCount} 行（第 ${startRow}–${endRow} 行）`);
    if (fills.length) warnings.push(`${sheetName}：补齐 ${fills.length} 行`);
  }

  const actions = { new: 0, fill: 0, skip: 0, diff: 0 };
  for (const r of reportRows) {
    if (actions[r.action] === undefined) actions[r.action] = 0;
    actions[r.action] += 1;
  }

  const report = {
    mode,
    generatedAt: new Date().toISOString(),
    sheets: plans.map((p) => ({
      name: p.sheetName,
      startRow: p.startRow,
      appendRows: p.appendRows.length,
      fills: p.fills.length,
      endRow: p.appendRows.length ? p.startRow + p.appendRows.length - 1 : null,
    })),
    actions,
    rows: reportRows,
    totals: {
      rows: reportRows.length,
      ok: reportRows.filter((r) => r.status === 'ok').length,
      warn: reportRows.filter((r) => r.status === 'warn').length,
      error: reportRows.filter((r) => r.status === 'error').length,
      pending: reportRows.filter((r) => (r.pending || []).length).length,
    },
    warnings,
    errors,
  };

  return { errors, warnings, plans, report, logEntries };
}

module.exports = { buildPlans, shiftFormula, dedupeKey, DEFAULT_FORMULAS };
