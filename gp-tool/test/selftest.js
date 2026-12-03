'use strict';
/**
 * 自检脚本：跑一遍完整流程，打印动作统计，并对输出做结构与公式校验。
 *
 * 用法：
 *   PYTHON_BIN=... node test/selftest.js <文件...>
 * 例：
 *   node test/selftest.js 合同.xlsx 核价单1.xlsx 核价单2.xlsx PMC.xlsx [上期汇总表.xlsx]
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const config = require('../src/config');
const engine = require('../src/engine');

const args = process.argv.slice(2);
if (args.length < 3) {
  console.error('用法: node test/selftest.js <文件1> <文件2> <文件3> [...]');
  process.exit(2);
}

const files = args.map((p) => ({ path: path.resolve(p), originalname: path.basename(p) }));

(async () => {
  const t0 = Date.now();
  const { report, outPath } = await engine.run(files, {}, (stage, detail) => {
    process.stdout.write(`  · ${stage}${detail && detail.file ? ` ${detail.file.name} → ${detail.file.kindLabel}` : ''}\n`);
  });

  console.log('\n=== 报告 ===');
  console.log('模式:', report.mode, '| 动作:', JSON.stringify(report.actions));
  console.log('工作表:', (report.sheets || []).map((s) => `${s.name}(新增${s.appendRows}/补齐${s.fills})`).join(' , '));
  console.log('统计:', JSON.stringify(report.totals));
  for (const row of (report.rows || []).slice(0, 12)) {
    console.log(`  [${row.action}] 第${row.row}行 ${row.orderNo} | ${row.goodsNo} | Q=${row.material} V=${row.assembly}`
      + ` | 补:${(row.filled || []).join('') || '-'} 缺:${(row.pending || []).join('') || '-'}`);
    for (const i of row.issues) console.log(`      [${i.level}] ${i.col}: ${i.msg}`);
  }
  if ((report.rows || []).length > 12) console.log(`  …… 共 ${report.rows.length} 行`);
  (report.errors || []).forEach((e) => console.log('  !! ' + e));
  if (!outPath) {
    console.log('\n(预览模式，没有生成文件)');
    return;
  }
  console.log('\n输出:', outPath, (fs.statSync(outPath).size / 1024).toFixed(0), 'KB',
    `用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ---- 结构校验 ----
  const check = `
import json, openpyxl
wb = openpyxl.load_workbook(${JSON.stringify(outPath)})
out = {"sheets": wb.sheetnames, "detail": []}
for name, start, count in ${JSON.stringify((report.sheets || []).map((s) => [s.name, s.startRow, s.appendRows]))}:
    if count == 0: continue
    ws = wb[name]
    rows = []
    for r in range(start, start + count):
        rows.append({c: ws[f"{c}{r}"].value for c in "ABCDEFGHIJKLMNOPQRSTUVX"})
    out["detail"].append({"sheet": name, "merges": len(ws.merged_cells.ranges),
                          "cf": len(ws.conditional_formatting._cf_rules), "rows": rows})
print(json.dumps(out, ensure_ascii=False, default=str))
`;
  const res = JSON.parse(execFileSync(config.pythonBin, ['-c', check], { encoding: 'utf8' }));

  console.log('\n=== 输出校验 ===');
  console.log('工作表:', res.sheets.join(', '));
  const problems = [];
  for (const d of res.detail) {
    console.log(`  ${d.sheet}: 合并 ${d.merges} / 条件格式 ${d.cf}`);
    d.rows.forEach((r, i) => {
      const rowNo = (i === 0) ? '首行' : `第${i + 1}行`;
      const cols = i === 0 ? ['K', 'L', 'M', 'N', 'O', 'P', 'R', 'S', 'T', 'U']
        : ['K', 'L', 'N', 'P', 'R', 'S', 'U'];
      for (const c of cols) {
        if (!r[c] || String(r[c]).indexOf('=') !== 0) problems.push(`${d.sheet} ${rowNo} ${c} 列缺少公式`);
      }
      console.log('   ', JSON.stringify(r));
    });
  }
  if (problems.length) {
    console.log('\n!! 校验失败:');
    problems.slice(0, 10).forEach((p) => console.log('   ', p));
    process.exit(1);
  }
  console.log('\n✓ 公式校验通过');
})().catch((e) => {
  console.error('自检失败:', e.message);
  if (e.report) console.error(JSON.stringify(e.report.actions || e.report.errors, null, 1));
  process.exit(1);
});
