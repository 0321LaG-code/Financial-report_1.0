'use strict';
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');

function envInt(name, def) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) ? v : def;
}

const config = {
  root: ROOT,
  port: envInt('PORT', 8080),
  host: process.env.HOST || '0.0.0.0',

  // Python 可执行文件（容器内是 python3；macOS 本地可用 PYTHON_BIN 覆盖）
  pythonBin: process.env.PYTHON_BIN || 'python3',
  xlsxScript: path.join(ROOT, 'python', 'xlsx_io.py'),

  // 运行数据目录（上传、中间产物、生成结果）
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),

  // 内置空白模板（可被上传覆盖）
  templatePath: process.env.TEMPLATE_PATH || path.join(ROOT, 'templates', 'template.xlsx'),

  // 单个上传统计上限
  maxFileSize: envInt('MAX_FILE_MB', 80) * 1024 * 1024,

  // 保留最近 N 个任务（磁盘）
  keepJobs: envInt('KEEP_JOBS', 50),

  // python 单次执行超时
  pythonTimeout: envInt('PYTHON_TIMEOUT_MS', 5 * 60 * 1000),
};

config.jobsDir = path.join(config.dataDir, 'jobs');
config.uploadDir = path.join(config.dataDir, 'uploads');

for (const dir of [config.dataDir, config.jobsDir, config.uploadDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

module.exports = config;
