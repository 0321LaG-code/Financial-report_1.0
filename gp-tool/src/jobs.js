'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const jobs = new Map();

function create(files, dirOverride) {
  const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = dirOverride || path.join(config.jobsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const job = {
    id,
    dir,
    files,
    status: 'running', // running | done | failed
    stage: 'queued',
    detail: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    report: null,
    outPath: null,
    error: null,
  };
  jobs.set(id, job);
  prune();
  return job;
}

function get(id) {
  return jobs.get(id) || null;
}

function update(id, patch) {
  const job = jobs.get(id);
  if (!job) return null;
  Object.assign(job, patch);
  if (job.status !== 'running') job.finishedAt = new Date().toISOString();
  return job;
}

function prune() {
  if (jobs.size <= config.keepJobs) return;
  const sorted = [...jobs.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  while (sorted.length > config.keepJobs) {
    const victim = sorted.shift();
    jobs.delete(victim.id);
    try {
      fs.rmSync(victim.dir, { recursive: true, force: true });
    } catch (_) { /* ignore */ }
  }
}

function publicView(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    detail: job.detail,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    error: job.error,
    report: job.report,
    download: job.status === 'done' && job.outPath ? `/api/jobs/${job.id}/download` : null,
  };
}

module.exports = { create, get, update, publicView };
