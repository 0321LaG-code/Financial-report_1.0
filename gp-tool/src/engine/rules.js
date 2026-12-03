'use strict';

/**
 * 客户简称 -> 大类（v1.2.1 起）
 *   含中文的客户简称  -> 内销
 *   纯英文/数字简称    -> 外销
 *   特例：下列客户即使名字是中文，也判为外销
 *
 * 以后要加例外，直接往 EXPORT_OVERRIDE 里加关键字即可（包含匹配）。
 */
const EXPORT_OVERRIDE = ['牛油果'];

function classifyDomestic(customerName) {
  const name = String(customerName || '').trim();
  if (!name) return '';
  if (EXPORT_OVERRIDE.some((k) => name.includes(k))) return '外销';
  const hasCJK = /[\u3400-\u9FFF\uF900-\uFAFF]/.test(name);
  return hasCJK ? '内销' : '外销';
}

/** 合同"系列" -> 汇总表"类别"：去掉结尾的"系列" */
function stripSeries(series) {
  return String(series || '').trim().replace(/系列\s*$/, '').trim();
}

/** 订单号归一化：取第一段 4 位以上的数字。'YT-26416' -> '26416'、'26416-W50' -> '26416' */
function normOrderKey(s) {
  const m = String(s || '').match(/(\d{4,})/);
  return m ? m[1] : null;
}

/** 有旭货号归一化：'YT-LEDH58-150W' -> 'H58-150W'；'YT-NP-FL36-50W' -> 'FL36-50W' */
function normGoods(h) {
  let s = String(h || '')
    .toUpperCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/^\(YTSC\)/, '')
    .replace(/^YTSC-/, '')
    .replace(/^YT-/, '')
    .replace(/^LED(?=[A-Z]\d)/, '')
    .replace(/^NP[-/]/, '');
  return s;
}

/** 取开头的基本型号：'H58-150W 调功率/...' -> 'H58'；'FL21工作灯 3000K...' -> 'FL21' */
function baseModel(desc) {
  const t = String(desc || '').trim();
  if (!t) return '';
  const first = t.split(/\s+/)[0];
  const m1 = first.match(/^[A-Za-z]+\d+[A-Za-z]?/);
  if (m1) return m1[0].toUpperCase();
  const m2 = first.match(/^[A-Za-z]+/);
  if (m2) return m2[0].toUpperCase();
  return first;
}

/** 描述里的第一个词，例如 'FL36-50W 黑砂/...' -> 'FL36-50W' */
function firstToken(desc) {
  return String(desc || '').trim().split(/\s+/)[0] || '';
}

/** 判断是否"无透镜"款 */
function lensFlag(text) {
  const s = String(text || '');
  if (/无透镜/.test(s)) return '无透镜';
  if (/透镜/.test(s)) return '带透镜';
  return null;
}

/** 从文本里取功率：'150W±10%' / 'ZG150W' -> 150；'FL-SUB-150' -> 150 */
function powerOf(s) {
  const t = String(s || '');
  const m = t.match(/(\d{2,4})\s*[Ww](?![A-Za-z])/);
  if (m) return Number(m[1]);
  const m2 = t.match(/-(\d{2,4})\s*$/);
  if (m2) return Number(m2[1]);
  return null;
}

module.exports = {
  classifyDomestic, stripSeries, normOrderKey, normGoods, baseModel, firstToken, lensFlag, powerOf,
};
