'use strict';

const $ = (s) => document.querySelector(s);
const state = { files: [], jobId: null, timer: null, report: null };

const STAGE_ORDER = ['detect', 'parse', 'match', 'write', 'done'];
const STAGE_LABEL = {
  queued: '排队中…',
  detect: '正在识别文件类型…',
  parse: '正在解析合同 / 核价单 / PMC…',
  match: '正在匹配与校验…',
  write: '正在写入并保留公式…',
  done: '完成',
  failed: '失败',
};

const ACTION_LABEL = { new: '新增', fill: '补齐', skip: '跳过', diff: '差异' };
const ACTION_CLASS = { new: 'ok', fill: 'fill', skip: 'mut', diff: 'warn' };

// ---------------- 文件选择 ----------------
const drop = $('#drop');
const input = $('#fileInput');
const dirInput = $('#dirInput');

// WPS/Excel 打开文件时会生成 .~xxx.xlsx 之类的锁文件，必须过滤掉
const JUNK = /^(\.~|~\$|\._|\.DS_Store)/i;

$('#pick').addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
$('#pickDir').addEventListener('click', (e) => { e.stopPropagation(); dirInput.click(); });
dirInput.addEventListener('change', () => {
  addFiles([...dirInput.files]);
  dirInput.value = '';
});
drop.addEventListener('click', (e) => {
  if (e.target === drop || e.target.classList.contains('dz-icon') || e.target.classList.contains('dz-main')) {
    input.click();
  }
});
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
  e.preventDefault();
  drop.classList.add('over');
}));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
  e.preventDefault();
  drop.classList.remove('over');
}));
drop.addEventListener('drop', async (e) => {
  const dt = e.dataTransfer;
  try {
    const items = dt && dt.items;
    if (items && items.length && typeof items[0].webkitGetAsEntry === 'function') {
      const entries = [];
      for (const it of items) {
        const en = it.webkitGetAsEntry && it.webkitGetAsEntry();
        if (en) entries.push(en);
      }
      const collected = [];
      for (const en of entries) await collectEntry(en, collected);
      if (collected.length) { addFiles(collected); return; }
    }
  } catch (err) {
    // 浏览器不支持目录拖拽时退回普通文件
  }
  addFiles([...dt.files]);
});

function readAllEntries(reader) {
  return new Promise((resolve, reject) => {
    const out = [];
    const step = () => reader.readEntries((batch) => {
      if (!batch.length) return resolve(out);
      out.push(...batch);
      step();
    }, reject);
    step();
  });
}

async function collectEntry(entry, out) {
  if (!entry) return;
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push(file);
    return;
  }
  if (entry.isDirectory) {
    const entries = await readAllEntries(entry.createReader());
    for (const en of entries) await collectEntry(en, out);
  }
}
input.addEventListener('change', () => {
  addFiles([...input.files]);
  input.value = '';
});

function addFiles(list) {
  const junk = list.filter((f) => JUNK.test(f.name));
  const candidates = list.filter((f) => !JUNK.test(f.name));
  const ok = candidates.filter((f) => /\.(xlsx|xlsm)$/i.test(f.name));
  const bad = candidates.filter((f) => !/\.(xlsx|xlsm)$/i.test(f.name));
  if (junk.length) toast(`已自动忽略 ${junk.length} 个临时/锁文件（.~ 开头）`);
  if (bad.length) toast(`已忽略非 xlsx 文件：${bad.map((f) => f.name).join('、')}`);
  if (!ok.length) return;
  if (state.files.length + ok.length > 60) {
    toast('一次最多 60 个文件');
    return;
  }
  const seen = new Set(state.files.map((f) => `${f.name}|${f.size}|${f.lastModified}`));
  for (const f of ok) {
    const k = `${f.name}|${f.size}|${f.lastModified}`;
    if (seen.has(k)) continue;
    seen.add(k);
    state.files.push(f);
  }
  renderFiles();
}

function renderFiles() {
  const ul = $('#fileList');
  ul.innerHTML = '';
  state.files.forEach((f, i) => {
    const li = document.createElement('li');
    li.innerHTML = `
      <span class="fname">${escapeHtml(f.name)}</span>
      <span class="fsize">${(f.size / 1024).toFixed(0)} KB</span>
      <span class="fkind" data-idx="${i}">待识别</span>
      <button class="del" title="移除">×</button>`;
    li.querySelector('.del').addEventListener('click', () => {
      state.files.splice(i, 1);
      renderFiles();
    });
    ul.appendChild(li);
  });
  $('#run').disabled = state.files.length < 3;
  $('#tip').textContent = state.files.length < 3
    ? `还差 ${3 - state.files.length} 个文件（合同 / 核价单 / PMC）`
    : `已选 ${state.files.length} 个文件`;
}

// ---------------- 提交 ----------------
$('#run').addEventListener('click', async () => {
  const btn = $('#run');
  btn.disabled = true;
  const fd = new FormData();
  state.files.forEach((f) => fd.append('files', f));
  fd.append('preview', $('#preview').checked ? 'true' : 'false');
  fd.append('dropOtherYearSheets', $('#dropOther').checked ? 'true' : 'false');

  $('#progressCard').hidden = false;
  $('#resultCard').hidden = true;
  $('#errorBox').hidden = true;
  setStage('queued');
  $('#progressCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    const res = await fetch('/api/run', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '提交失败');
    state.jobId = data.jobId;
    poll();
  } catch (e) {
    fail(e.message);
  }
});

function poll() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/jobs/${state.jobId}`);
      const job = await res.json();
      if (!res.ok) throw new Error(job.error || '任务读取失败');

      setStage(job.stage, job.detail);
      if (job.status === 'done') {
        state.report = job.report;
        renderReport(job);
        $('#reset').hidden = false;
        $('#run').disabled = true;
        return;
      }
      if (job.status === 'failed') {
        if (job.report) renderDetected(job.report.files || []);
        fail(job.error || '处理失败');
        $('#reset').hidden = false;
        return;
      }
      poll();
    } catch (e) {
      fail(e.message);
    }
  }, 700);
}

function setStage(stage, detail) {
  const idx = STAGE_ORDER.indexOf(stage);
  document.querySelectorAll('#steps li').forEach((li, i) => {
    li.classList.toggle('active', i === idx);
    li.classList.toggle('done', idx > i);
  });
  const pct = stage === 'done' ? 100 : Math.max(6, (Math.max(idx, 0) / (STAGE_ORDER.length - 1)) * 100);
  $('#barFill').style.width = `${pct}%`;
  let text = STAGE_LABEL[stage] || '';
  if (stage === 'detect' && detail && detail.total) text += `（${detail.done}/${detail.total}）`;
  if (stage === 'detect' && detail && detail.file) text += ` 已识别：${detail.file.name} → ${detail.file.kindLabel}`;
  $('#progressText').textContent = text;
}

// ---------------- 结果 ----------------
function renderReport(job) {
  const r = job.report;
  $('#progressCard').hidden = true;
  $('#resultCard').hidden = false;

  const a = r.actions || {};
  const t = r.totals || {};
  const isPreview = r.preview;

  $('#stats').innerHTML = [
    stat('新增', a.new || 0, 'ok'),
    stat('补齐', a.fill || 0, 'fill'),
    stat('跳过', a.skip || 0, 'mut'),
    stat('差异', a.diff || 0, 'warn'),
    stat('仍待补', t.pending || 0, 'warn'),
    stat('异常', t.error || 0, 'error'),
  ].join('');

  renderDetected(r.files || []);

  const dl = $('#download');
  if (isPreview) {
    dl.style.display = 'none';
  } else {
    dl.style.display = '';
    dl.href = job.download;
    dl.setAttribute('download', `订单毛利汇总表_${(r.sheets || []).map((s) => s.name).join('_') || ''}.xlsx`);
  }

  renderTable(r);

  const info = [];
  if (isPreview) info.push('<b style="color:#1d4ed8">预览模式：只算没写，确认无误后取消勾选再跑一次</b>');
  (r.sheets || []).forEach((s) => {
    const parts = [];
    if (s.appendRows) parts.push(`新增 ${s.appendRows} 行（第 ${s.startRow}–${s.endRow} 行）`);
    if (s.fills) parts.push(`补齐 ${s.fills} 行`);
    info.push(`写入位置：<b>${escapeHtml(s.name)}</b> ${parts.length ? '· ' + parts.join(' · ') : '· 无变化'}`);
  });
  info.push(`合同 ${(r.contractFiles || []).length} 份 · 核价单 ${(r.pricingFiles || []).length} 份（${r.pricingModels} 个型号）· 模式：${r.mode === 'append' ? '追加到历史汇总表' : '基于空白模板生成'}`);
  if (r.pmcSheets && r.pmcSheets.length) {
    info.push(`PMC 检索范围（按优先级）：${r.pmcSheets.map((s) => `${escapeHtml(s.name)}(${s.rows}行)`).join('、')}`);
  }
  (r.warnings || []).forEach((w) => info.push(`提示：${escapeHtml(w)}`));
  (r.errors || []).forEach((w) => info.push(`<b style="color:#b91c1c">${escapeHtml(w)}</b>`));
  $('#matchInfo').innerHTML = info.map((x) => `<p>${x}</p>`).join('');

  $('#onlyIssues').checked = (a.diff || 0) + (t.warn || 0) + (t.error || 0) > 0;
  $('#onlyIssues').onchange = () => renderTable(state.report);
}

function stat(label, value, cls) {
  return `<div class="stat ${cls}"><div class="v">${value}</div><div class="l">${label}</div></div>`;
}

function renderDetected(files) {
  const el = $('#detected');
  el.innerHTML = files.map((f) => `
    <div class="chip ${f.kind}">
      <b>${escapeHtml(f.name)}</b>
      <span>${escapeHtml(f.kindLabel || f.kind)}</span>
    </div>`).join('');
}

function renderTable(r) {
  const only = $('#onlyIssues').checked;
  const rows = (r.rows || []).filter((x) => !only || x.action === 'diff' || x.status !== 'ok' || (x.pending || []).length);
  const tb = $('#reportTable tbody');
  tb.innerHTML = rows.map((x) => {
    const cls = x.status === 'error' ? ' class="error"' : (x.status === 'warn' ? ' class="warn"' : '');
    const badge = `<span class="tag ${ACTION_CLASS[x.action] || ''}">${ACTION_LABEL[x.action] || x.action}</span>`;
    const statusTag = (x.pending || []).length
      ? `<span class="tag warn">缺 ${x.pending.join('/')}</span>`
      : (x.status === 'error' ? '<span class="tag error">异常</span>'
        : (x.status === 'warn' ? '<span class="tag warn">需确认</span>' : '<span class="tag ok">正常</span>'));
    const msgs = (x.issues || []).map((i) => `<li class="${i.level}">${escapeHtml(i.msg)}</li>`).join('');
    const desc = x.desc || '';
    return `<tr${cls}>
      <td class="mono">${x.row === '-' ? '—' : x.row}</td>
      <td>${badge}</td>
      <td class="mono">${escapeHtml(x.orderNo || '')}</td>
      <td class="mono">${escapeHtml(x.goodsNo || '')}</td>
      <td class="desc">${escapeHtml(desc) || '<span class="dim">—</span>'}</td>
      <td class="num">${fmt(x.qty)}</td>
      <td class="num">${fmt(x.price)}</td>
      <td class="num">${fmt(x.material)}</td>
      <td class="num">${fmt(x.assembly)}</td>
      <td>${statusTag}</td>
      <td class="issues">${msgs ? `<ul>${msgs}</ul>` : '<span class="dim">—</span>'}</td>
    </tr>`;
  }).join('');
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="11" class="dim center">没有需要显示的行</td></tr>';
  }
}

function fail(msg) {
  $('#progressCard').hidden = true;
  $('#resultCard').hidden = false;
  $('#errorBox').hidden = false;
  $('#errorBox').textContent = msg;
  $('#stats').innerHTML = '';
  $('#reportTable tbody').innerHTML = '';
  $('#download').style.display = 'none';
  $('#reset').hidden = false;
  $('#run').disabled = false;
}

$('#reset').addEventListener('click', () => {
  state.files = [];
  state.jobId = null;
  state.report = null;
  renderFiles();
  $('#resultCard').hidden = true;
  $('#progressCard').hidden = true;
  $('#download').style.display = '';
  $('#run').disabled = true;
  $('#reset').hidden = true;
});

// ---------------- 工具 ----------------
function fmt(v) {
  if (v === null || v === undefined || v === '') return '<span class="dim">—</span>';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return escapeHtml(String(v));
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
let toastTimer = null;
function toast(msg) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

fetch('/api/health').then((r) => r.json()).then((d) => {
  if (d.version) $('#version').textContent = `v${d.version}`;
}).catch(() => {});
