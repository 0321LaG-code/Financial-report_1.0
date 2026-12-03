'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const config = require('../config');
const { parseContract } = require('./contract');
const { buildIndex: buildPmcIndex } = require('./pmc');
const { buildIndex: buildPriceIndex } = require('./pricing');
const { buildPlans } = require('./plan');
const { yearOf } = require('./cells');

const LOG_HEADER = ['时间', '动作', '订单号', '品名', '来源文件', '补充列', '说明'];

function runPython(args, timeoutMs = config.pythonTimeout) {
  return new Promise((resolve, reject) => {
    execFile(config.pythonBin, [config.xlsxScript, ...args], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || '').trim() || err.message;
        return reject(new Error(`表格处理失败：${detail}`));
      }
      resolve({ stdout, stderr });
    });
  });
}

/** 一个进程批量识别所有文件 */
async function detectMany(files, dir) {
  const reqPath = path.join(dir, 'detect-request.json');
  const outPath = path.join(dir, 'detect-result.json');
  fs.writeFileSync(reqPath, JSON.stringify({ files: files.map((f) => f.path) }), 'utf8');
  await runPython(['auto-many', '--files', reqPath, '--out', outPath]);
  return JSON.parse(fs.readFileSync(outPath, 'utf8')).results || [];
}

const KIND_LABEL = {
  contract: '业务下单合同',
  pricing: '给财务的核价单',
  pmc: 'PMC维护数据',
  summary: '订单毛利汇总表',
  unknown: '无法识别',
  error: '读取失败',
};

/**
 * 主流程
 * @param {{path:string, originalname:string}[]} files
 * @param {{preview?:boolean, dropOtherYearSheets?:boolean}} options
 */
async function run(files, options, onProgress, workDirArg) {
  const dir = workDirArg || fs.mkdtempSync(path.join(config.dataDir, 'tmp-'));
  fs.mkdirSync(dir, { recursive: true });
  const progress = (s, d) => onProgress && onProgress(s, d);
  const report = { files: [], notices: [], errors: [] };

  // ---------- 0. 丢掉 WPS/Excel 的锁文件与系统文件 ----------
  const JUNK = /^(\.~|~\$|\._|\.DS_Store)/i;
  const dropped = files.filter((f) => JUNK.test(path.basename(f.originalname || f.path)));
  if (dropped.length) {
    files = files.filter((f) => !JUNK.test(path.basename(f.originalname || f.path)));
    report.notices.push(`已自动忽略 ${dropped.length} 个临时/锁文件：${dropped.map((d) => d.originalname).join('、')}`);
  }
  if (!files.length) throw new Error('没有可处理的文件（全部是临时/锁文件）');

  // ---------- 1. 批量识别 ----------
  progress('detect', { total: files.length, done: 0 });
  const results = await detectMany(files, dir);

  const buckets = { contract: [], pricing: [], pmc: [], summary: [], unknown: [] };
  results.forEach((r, i) => {
    const name = (files[i] && files[i].originalname) || path.basename(r.path);
    const entry = {
      name,
      kind: r.kind,
      kindLabel: KIND_LABEL[r.kind] || r.kind,
      scores: r.scores,
      error: r.error || null,
    };
    report.files.push(entry);
    if (r.kind === 'error') {
      report.errors.push(`${name}：读取失败（${r.error}）`);
      buckets.unknown.push({ ...r, entry });
      return;
    }
    if (buckets[r.kind]) buckets[r.kind].push({ ...r, entry });
    else buckets.unknown.push({ ...r, entry });
    progress('detect', { total: files.length, done: i + 1, file: entry });
  });

  const unknown = report.files.filter((f) => f.kind === 'unknown' || f.kind === 'error');
  if (unknown.length) {
    report.errors.push(`以下文件无法识别为四类表格之一：${unknown.map((u) => u.name).join('、')}`);
  }
  if (!buckets.contract.length) report.errors.push('缺少业务下单合同文件');
  if (!buckets.pricing.length) report.errors.push('缺少给财务的核价单文件');
  if (!buckets.pmc.length) report.errors.push('缺少 PMC维护数据文件');
  if (report.errors.length) {
    const e = new Error(report.errors.join('；'));
    e.report = report;
    throw e;
  }

  // ---------- 2. 解析合同（可能有多份） ----------
  progress('parse');
  const orders = [];
  for (const b of buckets.contract) {
    let c;
    try {
      c = parseContract(b.data);
    } catch (err) {
      orders.push({ sourceFile: b.entry.name, error: err.message, products: [] });
      continue;
    }
    if (c.error) {
      orders.push({ sourceFile: b.entry.name, error: c.error, products: [] });
      continue;
    }
    orders.push({
      sourceFile: b.entry.name,
      orderNo: c.orderNo,
      orderDate: c.orderDate,
      deliveryDate: c.deliveryDate,
      customerName: c.customerFullName || '',
      customerCode: c.customerCode,
      follower: c.follower,
      products: (c.products || []).map((p) => ({ ...p })),
    });
  }

  const years = [...new Set(orders.filter((o) => o.orderDate).map((o) => yearOf(o.orderDate)))];
  const primaryYear = years.length ? Math.max(...years) : new Date().getFullYear();

  // ---------- 3. 建立索引 ----------
  const pmcIdx = buildPmcIndex(buckets.pmc[0].data, primaryYear);

  const allModels = [];
  const allSheets = [];
  for (const b of buckets.pricing) {
    for (const m of (b.data.models || [])) allModels.push({ ...m, file: b.entry.name });
    for (const s of (b.data.sheets || [])) allSheets.push(s);
  }
  const priceIdx = buildPriceIndex({ models: allModels, sheets: allSheets });

  // ---------- 4. 基表 ----------
  let basePayload;
  let sourcePath;
  let mode;
  if (buckets.summary.length) {
    basePayload = buckets.summary[0].data;
    sourcePath = buckets.summary[0].path;
    mode = 'append';
  } else {
    if (!fs.existsSync(config.templatePath)) {
      throw new Error(`未上传历史汇总表，且内置模板不存在：${config.templatePath}`);
    }
    const outJson = path.join(dir, 'base-template.json');
    const res2 = await detectMany([{ path: config.templatePath, originalname: 'template.xlsx' }], dir);
    if (!res2.length || res2[0].kind !== 'summary') throw new Error('内置模板不是有效的订单毛利汇总表');
    basePayload = res2[0].data;
    sourcePath = config.templatePath;
    mode = 'generate';
  }
  report.mode = mode;
  report.preview = Boolean(options && options.preview);

  // ---------- 5. 生成计划 ----------
  progress('match');
  const singleOrder = orders.filter((o) => o.orderNo && !o.error).length === 1;
  const { errors, warnings, plans, report: rep, logEntries } = buildPlans({
    orders, base: basePayload, pmcIdx, priceIdx, mode, singleOrder,
  });

  const initialErrors = [...(report.errors || [])];
  Object.assign(report, rep || {});
  report.errors = initialErrors;
  report.pmcSheets = pmcIdx.sheets
    .slice()
    .sort((a, b) => a.priority - b.priority || b.count - a.count)
    .slice(0, 8)
    .map((s) => ({ name: s.name, year: s.year, rows: s.count }));
  report.pricingModels = priceIdx.models.length;
  report.pricingFiles = buckets.pricing.map((b) => b.entry.name);
  report.contractFiles = buckets.contract.map((b) => b.entry.name);
  report.errors = [...initialErrors, ...(errors || [])];

  if (!plans) {
    const e = new Error((errors && errors.length ? errors.join('；') : '没有可写入的数据'));
    e.report = report;
    throw e;
  }

  // ---------- 6. 写文件 ----------
  if (report.preview) {
    report.notes = ['预览模式：没有生成文件，确认无误后取消勾选再跑一次'];
    progress('done');
    return { report, outPath: null };
  }

  progress('write');
  const planPath = path.join(dir, 'plan.json');
  const outPath = path.join(dir, 'result.xlsx');

  const prevLog = (basePayload.logRows || []).filter((r) => r && r.length);
  const prevBody = prevLog.length && String(prevLog[0][0] || '').trim() === LOG_HEADER[0]
    ? prevLog.slice(1) : prevLog;

  const planFile = {
    plans,
    importLog: { header: LOG_HEADER, rows: [...prevBody, ...(logEntries || [])].slice(-5000) },
    dropOtherYearSheets: Boolean(options && options.dropOtherYearSheets) && mode === 'generate',
  };
  fs.writeFileSync(planPath, JSON.stringify(planFile), 'utf8');
  await runPython(['write', '--source', sourcePath, '--plan', planPath, '--out', outPath], 10 * 60 * 1000);

  if (!fs.existsSync(outPath)) throw new Error('写入失败：没有生成结果文件');
  report.output = { file: 'result.xlsx', size: fs.statSync(outPath).size };

  progress('done');
  return { report, outPath };
}

module.exports = { run, detectMany, KIND_LABEL, LOG_HEADER };
