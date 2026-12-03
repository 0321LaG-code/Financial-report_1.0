'use strict';
const path = require('path');
const express = require('express');
const config = require('./config');
const api = require('./routes');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(config.root, 'public'), { maxAge: '1h' }));
app.use('/api', api);

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message || '服务器内部错误' });
});

const server = app.listen(config.port, config.host, () => {
  const v = require('../package.json').version;
  console.log(`订单毛利汇总表工具 v${v}`);
  console.log(`  HTTP:   http://localhost:${config.port}`);
  console.log(`  数据目录: ${config.dataDir}`);
  console.log(`  模板:   ${config.templatePath}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
