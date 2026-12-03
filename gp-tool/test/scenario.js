'use strict';
/**
 * 场景测试：模拟财务一个月的真实维护流程
 *   ① 首次生成（空白模板）
 *   ② 同一批文件再跑一次  → 应全部跳过（幂等）
 *   ③ 把 G/Q/V/X 抹掉后再跑 → 应全部补齐
 *
 * 用法：
 *   PYTHON_BIN=... node test/scenario.js <合同> <核价单...> --pmc <PMC> [--keep]
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const config = require('../src/config');
const engine = require('../src/engine');

const argv = process.argv.slice(2);
const files = [];
let pmc = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--pmc') pmc = argv[++i];
  else files.push(argv[i]);
}
if (!files.length || !pmc) {
  console.error('用法: node test/scenario.js <合同> <核价单...> --pmc <PMC>');
  process.exit(2);
}

const all = [...files, pmc].map((p) => ({ path: path.resolve(p), originalname: path.basename(p) }));
const dir = path.join(config.dataDir, 'scenario');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

const py = (code) => execFileSync(config.pythonBin, ['-c', code], { encoding: 'utf8' });
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) process.exitCode = 1;
};

async function run(label, inputFiles, workDir) {
  console.log(`\n=== ${label} ===`);
  const { report, outPath } = await engine.run(inputFiles, {}, () => {}, workDir);
  console.log('  动作:', JSON.stringify(report.actions),
    '| 写入:', (report.sheets || []).map((s) => `${s.name} 新增${s.appendRows}/补齐${s.fills}`).join(', '));
  for (const r of report.rows) {
    console.log(`    [${r.action}] 第${r.row}行 ${r.orderNo} ${r.goodsNo} 补:${(r.filled || []).join('') || '-'} 缺:${(r.pending || []).join('') || '-'}`);
  }
  return { report, outPath };
}

(async () => {
  // ---------- ① 首次生成 ----------
  const w1 = path.join(dir, 'r1');
  const r1 = await run('① 首次生成（空白模板）', all, w1);
  ok(r1.report.actions.new === 2, `新增应为 2 行，实际 ${r1.report.actions.new}`);

  const sheet = r1.report.sheets[0].name;
  const firstRow = r1.report.sheets[0].startRow;
  const rowCount1 = r1.report.sheets[0].appendRows;

  // ---------- ② 幂等：同一批再跑 ----------
  const withSummary = [...all, { path: r1.outPath, originalname: '订单毛利汇总表_上期.xlsx' }];
  const w2 = path.join(dir, 'r2');
  const r2 = await run('② 同一批文件追加到刚生成的表（应全部跳过）', withSummary, w2);
  ok(r2.report.actions.new === 0, `新增应为 0，实际 ${r2.report.actions.new}`);
  ok(r2.report.actions.skip === 2, `跳过应为 2，实际 ${r2.report.actions.skip}`);

  // ---------- ③ 补齐：抹掉 G/Q/V/X ----------
  const blanked = path.join(dir, 'blanked.xlsx');
  py(`
import openpyxl
wb = openpyxl.load_workbook(${JSON.stringify(r1.outPath)})
ws = wb[${JSON.stringify(sheet)}]
for r in range(${firstRow}, ${firstRow + rowCount1}):
    for c in (7, 17, 22, 24):   # G Q V X
        ws.cell(row=r, column=c).value = None
wb.save(${JSON.stringify(blanked)})
print("blanked")
`);
  const w3 = path.join(dir, 'r3');
  const r3 = await run('③ 抹掉 G/Q/V/X 后补齐', [...all, { path: blanked, originalname: '订单毛利汇总表_上期.xlsx' }], w3);
  ok(r3.report.actions.fill === 2, `补齐应为 2 行，实际 ${r3.report.actions.fill}`);
  ok(r3.report.actions.new === 0, `不应新增，实际 ${r3.report.actions.new}`);

  const check = py(`
import json, openpyxl
wb = openpyxl.load_workbook(${JSON.stringify(r3.outPath)})
ws = wb[${JSON.stringify(sheet)}]
out = []
for r in range(${firstRow}, ${firstRow + rowCount1}):
    out.append({"G": ws.cell(row=r, column=7).value,
                "Q": ws.cell(row=r, column=17).value,
                "V": ws.cell(row=r, column=22).value,
                "X": ws.cell(row=r, column=24).value,
                "fill": ws.cell(row=r, column=7).fill.fgColor.rgb,
                "note": bool(ws.cell(row=r, column=17).comment)})
print(json.dumps(out, ensure_ascii=False))
`);
  const rows = JSON.parse(check);
  console.log('  补齐后的行:', JSON.stringify(rows));
  ok(rows.every((x) => x.G && x.Q !== null && x.V !== null && x.X), 'G/Q/V/X 都应被补上');
  ok(rows.every((x) => !x.note), '补齐后应清掉「待复核」批注');

  // ---------- ④ 预览模式 ----------
  const w4 = path.join(dir, 'r4');
  const r4 = await engine.run(all, { preview: true }, () => {}, w4);
  ok(r4.outPath === null, '预览模式不应生成文件');
  ok(r4.report.preview === true, '报告应标记 preview');

  console.log('\n完成。中间文件在', dir);
})();
