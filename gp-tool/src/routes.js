'use strict';
const path = require('path');
const fs = require('fs');
const express = require('express');
const multer = require('multer');

const config = require('./config');
const jobs = require('./jobs');
const engine = require('./engine');

const router = express.Router();

/** multer 的 originalname 是 latin1 解码的，中文会乱码，这里转回 UTF-8 */
function fixName(name) {
  try {
    const utf8 = Buffer.from(name, 'latin1').toString('utf8');
    return /�/.test(utf8) ? name : utf8;
  } catch (_) {
    return name;
  }
}

const storage = multer.diskStorage({
  destination(req, file, cb) {
    if (!req._uploadDir) {
      req._uploadDir = path.join(config.uploadDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      fs.mkdirSync(req._uploadDir, { recursive: true });
    }
    cb(null, req._uploadDir);
  },
  filename(req, file, cb) {
    // 保留原文件名（用于识别提示），去掉路径分隔符
    const safe = path.basename(file.originalname).replace(/[\\/:*?"<>|]/g, '_');
    cb(null, safe);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: config.maxFileSize, files: 60 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext === '.xlsx' || ext === '.xlsm') return cb(null, true);
    cb(new Error(`只支持 .xlsx 文件：${file.originalname}`));
  },
});

router.get('/health', (req, res) => {
  res.json({ ok: true, version: require('../package.json').version, time: new Date().toISOString() });
});

router.post('/run', (req, res) => {
  upload.array('files', 8)(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    const files = (req.files || []).map((f) => ({ path: f.path, originalname: fixName(f.originalname) }));
    if (!files.length) return res.status(400).json({ error: '请至少上传合同、核价单、PMC 维护数据三类文件' });

    const options = {
      preview: String(req.body.preview || '') === 'true',
      dropOtherYearSheets: String(req.body.dropOtherYearSheets || '') === 'true',
    };

    const job = jobs.create(files, req._uploadDir);
    res.status(202).json({ jobId: job.id });

    // 后台执行
    (async () => {
      try {
        const { report, outPath } = await engine.run(files, options, (stage, detail) => {
          jobs.update(job.id, { stage, detail: detail || null });
        }, job.dir);
        jobs.update(job.id, { status: 'done', stage: 'done', report, outPath: outPath || null });
        fs.writeFileSync(path.join(job.dir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
      } catch (e) {
        jobs.update(job.id, {
          status: 'failed',
          stage: 'failed',
          error: e.message || String(e),
          report: e.report || null,
        });
      }
    })();
  });
});

router.get('/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在或已过期' });
  res.json(jobs.publicView(job));
});

router.get('/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.outPath || !fs.existsSync(job.outPath)) {
    return res.status(404).json({ error: '结果文件不存在' });
  }
  const stamp = (job.report && job.report.orderNo) || job.id;
  const name = `订单毛利汇总表_${stamp}.xlsx`;
  res.download(job.outPath, name);
});

module.exports = router;
