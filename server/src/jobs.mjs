// 生图任务队列：Gemini 网页端不适合高并发，这里串行排队、限制单任务时长，并记录最近任务供控制台展示。
import path from 'node:path';
import { BridgeError, dateFolder } from './util.mjs';

export class JobQueue {
  constructor({ cfg, engine, log, concurrency = 1 }) {
    this.cfg = cfg;
    this.engine = engine;
    this.log = log;
    this.concurrency = Math.max(1, concurrency);
    this.pending = [];
    this.active = 0;
    this.history = [];
    this.seq = 0;
    this.totalOk = 0;
    this.totalFailed = 0;
  }

  stats() {
    return {
      active: this.active,
      pending: this.pending.length,
      concurrency: this.concurrency,
      totalOk: this.totalOk,
      totalFailed: this.totalFailed,
    };
  }

  recent(limit = 30) {
    return this.history.slice(-limit).reverse();
  }

  updateHistory(job) {
    const idx = this.history.findIndex((h) => h.id === job.id);
    const snapshot = {
      id: job.id,
      kind: job.kind,
      state: job.state,
      stage: job.stage,
      model: job.model,
      n: job.n,
      aspectRatio: job.aspectRatio || null,
      promptPreview: job.prompt.length > 120 ? `${job.prompt.slice(0, 120)}…` : job.prompt,
      createdAt: job.createdAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      durationMs: job.startedAt ? (job.finishedAt || Date.now()) - job.startedAt : null,
      images: job.result ? job.result.images.map((im) => ({ urlPath: im.urlPath, mime: im.mime, width: im.width, height: im.height, bytes: im.bytes })) : [],
      backendModel: job.result?.backendModel || '',
      error: job.error ? { message: job.error.message, code: job.error.code } : null,
    };
    if (idx >= 0) this.history[idx] = snapshot;
    else this.history.push(snapshot);
    if (this.history.length > 200) this.history.splice(0, this.history.length - 200);
  }

  // spec: { kind:'generation'|'edit', prompt, n, aspectRatio, files, model, id }
  // 返回 { job, promise }
  enqueue(spec) {
    const now = new Date();
    const job = {
      id: spec.id,
      kind: spec.kind,
      prompt: spec.prompt,
      n: spec.n,
      aspectRatio: spec.aspectRatio || null,
      files: spec.files || [],
      model: spec.model,
      state: 'queued',
      stage: 'queued',
      createdAt: Date.now(),
      outDir: spec.outDir,
      relDir: spec.relDir,
      result: null,
      error: null,
    };
    this.updateHistory(job);
    const promise = new Promise((resolve, reject) => {
      job._resolve = resolve;
      job._reject = reject;
      this.pending.push(job);
      this.log(`[job ${job.id}] 入队：kind=${job.kind} n=${job.n} ratio=${job.aspectRatio || '-'} model=${job.model}`);
      this.pump();
    });
    return { job, promise };
  }

  pump() {
    while (this.active < this.concurrency && this.pending.length) {
      const job = this.pending.shift();
      this.active++;
      this.execute(job).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  async execute(job) {
    job.state = 'running';
    job.startedAt = Date.now();
    job.stage = 'preparing';
    this.updateHistory(job);

    let settled = false;
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new BridgeError(504, `生图任务超过 ${Math.round(this.cfg.jobTimeoutMs / 1000)} 秒仍未完成，已放弃等待`, 'job_timeout', 'server_error'));
      }, this.cfg.jobTimeoutMs);
    });
    // 防止未处理的 rejection 提示
    timeoutPromise.catch(() => {});

    try {
      const runPromise = this.engine.generate(job, (stage) => {
        job.stage = stage;
        this.updateHistory(job);
      });
      runPromise.catch(() => {});
      const result = await Promise.race([runPromise, timeoutPromise]);
      settled = true;
      job.state = 'succeeded';
      job.stage = 'done';
      job.finishedAt = Date.now();
      job.result = result;
      job.result.images = result.images.map((im) => {
        const rel = path.relative(this.cfg.paths.outputDir, im.path).split(path.sep).join('/');
        return {
          path: im.path,
          urlPath: `/files/${rel}`,
          mime: im.mime,
          width: im.width,
          height: im.height,
          bytes: im.bytes,
        };
      });
      this.totalOk++;
      this.updateHistory(job);
      this.log(`[job ${job.id}] 完成：${job.result.images.length} 张，用时 ${((job.finishedAt - job.startedAt) / 1000).toFixed(1)}s`);
      job._resolve(job.result);
    } catch (e) {
      settled = true;
      const err = e instanceof BridgeError ? e : new BridgeError(500, String(e?.message || e), 'internal_error', 'server_error');
      job.state = 'failed';
      job.stage = 'failed';
      job.finishedAt = Date.now();
      job.error = err;
      this.totalFailed++;
      this.updateHistory(job);
      this.log(`[job ${job.id}] 失败（${err.status} ${err.code}）：${err.message}`);
      job._reject(err);
    } finally {
      if (timer) clearTimeout(timer);
      if (!settled) this.log(`[job ${job.id}] 状态异常`);
    }
  }
}

export { dateFolder };