'use strict';
/**
 * 单元格编码：python 侧输出 {t:'s'|'n'|'d'|'b', v:any} 或 null
 * 这里统一成文本 / 数字 / 日期字符串三种取法。
 */

function text(c) {
  if (c === null || c === undefined) return '';
  if (typeof c === 'object') {
    const v = c.v;
    if (v === null || v === undefined) return '';
    return String(v).replace(/\u00a0/g, ' ').replace(/\r/g, '').trim();
  }
  return String(c).replace(/\u00a0/g, ' ').trim();
}

/** 去掉所有空白与换行，用于表头比较（' 产品描述\n' -> '产品描述'） */
function key(c) {
  return text(c).replace(/[\s\u3000]+/g, '');
}

function num(c) {
  if (c === null || c === undefined) return null;
  const raw = typeof c === 'object' ? c.v : c;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[,，\s￥¥$]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 日期统一成 YYYY-MM-DD 字符串 */
function date(c) {
  if (c === null || c === undefined) return null;
  const raw = typeof c === 'object' ? c.v : c;
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  // Excel 序列号
  if (/^\d{5}$/.test(s)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  return null;
}

function yearOf(dateStr) {
  if (!dateStr) return null;
  const m = String(dateStr).match(/^(\d{4})/);
  return m ? parseInt(m[1], 10) : null;
}

module.exports = { text, key, num, date, yearOf };
