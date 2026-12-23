import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-run-supplements-'));
process.env.CODEUP_DATA_DIR = tmpDir;
delete process.env.CODEUP_DB_PATH;

const distDir = path.resolve(import.meta.dirname, '../dist');
const config = await import(pathToFileURL(path.join(distDir, 'config.js')).href);
const db = await import(pathToFileURL(path.join(distDir, 'db/index.js')).href);
const supplements = await import(pathToFileURL(path.join(distDir, 'uploads/supplements.js')).href);
const contextSync = await import(pathToFileURL(path.join(distDir, 'runners/context-sync.js')).href);
const streamHub = await import(pathToFileURL(path.join(distDir, 'runners/stream-hub.js')).href);
const storageService = await import(pathToFileURL(path.join(distDir, 'storage/service.js')).href);
const { runsRouter } = await import(pathToFileURL(path.join(distDir, 'routes/runs.js')).href);

function createUploadImage(filename, bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])) {
  fs.mkdirSync(config.UPLOADS_DIR, { recursive: true });
  const full = path.join(config.UPLOADS_DIR, filename);
  fs.writeFileSync(full, bytes);
  return full;
}

function createUploadAttachment(filename, origName, content = '# spec\nhello', createSidecar = true) {
  fs.mkdirSync(config.UPLOADS_DIR, { recursive: true });
  const full = path.join(config.UPLOADS_DIR, filename);
  fs.writeFileSync(full, content, 'utf8');
  if (createSidecar) {
    fs.writeFileSync(
      `${full}.meta.json`,
      JSON.stringify({
        name: origName,
        ext: path.extname(origName).replace(/^\./, '').toLowerCase() || 'md',
        size: Buffer.byteLength(content, 'utf8'),
        charCount: content.length,
      }),
      'utf8'
    );
  }
  return full;
}

function makeRun(id, overrides = {}) {
  const now = Date.now();
  return db.createRunRecord({
    id,
    workitem_id: 'wi-iso-1',
    workitem_serial: 'ISO-1',
    workitem_subject: 'Per-session supplements test',
    workitem_type: 'Task',
    repo_id: '__testcase_scratch__',
    runner: 'codex',
    model: '',
    effort: '',
    actual_model: '',
    actual_effort: '',
    last_usage: '{}',
    permission_mode: 'workspace',
    workspace_mode: 'direct',
    mode: 'execute',
    status: 'waiting_review',
    branch_name: '',
    base_branch: '',
    worktree_path: tmpDir,
    session_id: 'sess-' + id,
    user_notes: '',
    user_images: '[]',
    user_attachments: '[]',
    context_revision: 0,
    synced_user_notes: '',
    synced_user_images: '[]',
    synced_user_attachments: '[]',
    summary: '',
    error_message: '',
    mr_url: '',
    created_at: now,
    updated_at: now,
    ...overrides,
  });
}

async function startTestServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/runs', runsRouter);
  app.use((err, _req, res, _next) => {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err?.message || String(err) });
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test.after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Windows SQLite WAL handle closes on process exit
  }
});

test('normalizeUploadImagesInput & normalizeUploadAttachmentsInput enforce strict categories, canonical URLs, dedup, and lightweight metadata reads', () => {
  const imgPath = createUploadImage('norm-img-1.png', Buffer.alloc(123, 7));
  const docPath = createUploadAttachment('norm-doc-1.md', '需求规格.md', 'hello world', true);
  assert.ok(fs.existsSync(imgPath));
  assert.ok(fs.existsSync(docPath));
  assert.equal(fs.existsSync(`${docPath}.extracted.md`), false);

  // Strict category enforcement: docs rejected in images, images rejected in attachments
  assert.throws(
    () => supplements.normalizeUploadImagesInput(['norm-doc-1.md'], { strict: true }),
    /无效|不支持/
  );
  assert.throws(
    () => supplements.normalizeUploadAttachmentsInput(['norm-img-1.png'], { strict: true }),
    /无效|不支持/
  );
  assert.throws(
    () => supplements.normalizeUploadImagesInput('not-an-array', { strict: true }),
    /必须是数组/
  );
  assert.throws(
    () => supplements.normalizeUploadImagesInput([{ bad: true }], { strict: true }),
    /无效项/
  );
  assert.throws(
    () =>
      supplements.normalizeUploadImagesInput(['missing-expired.png'], {
        strict: true,
        rejectMissing: true,
      }),
    /已失效或不存在/
  );

  // Canonical URL & real disk size override spoofed client values; duplicates removed in order
  const imgs = supplements.normalizeUploadImagesInput(
    [
      { filename: 'norm-img-1.png', name: '截图A.png', size: 999999, url: 'https://evil.example/x.png' },
      'norm-img-1.png',
    ],
    { strict: true }
  );
  assert.equal(imgs.length, 1);
  assert.deepEqual(imgs[0], {
    filename: 'norm-img-1.png',
    name: '截图A.png',
    size: 123,
    url: '/api/uploads/norm-img-1.png',
  });

  // Attachment display meta reads tiny .meta.json ONLY and NEVER creates .extracted.md
  const atts = supplements.normalizeUploadAttachmentsInput(
    [{ filename: 'norm-doc-1.md', warning: '测试提醒' }, 'norm-doc-1.md'],
    { strict: true }
  );
  assert.equal(atts.length, 1);
  assert.equal(atts[0].filename, 'norm-doc-1.md');
  assert.equal(atts[0].name, '需求规格.md');
  assert.equal(atts[0].charCount, 11);
  assert.equal(atts[0].warning, '测试提醒');
  assert.equal(fs.existsSync(`${docPath}.extracted.md`), false, 'lightweight display meta must NOT trigger extraction');
});

test('PATCH /api/runs/:id/context isolates sessions, increments context_revision, preserves updated_at, and validates payloads', async () => {
  createUploadImage('iso-a.png');
  createUploadImage('iso-b.png');
  createUploadAttachment('iso-a.md', 'A文档.md', 'doc A');
  createUploadAttachment('iso-b.md', 'B文档.md', 'doc B');

  db.upsertWorkitemPrefs('wi-iso-1', {
    user_notes: 'shared pre-run draft',
    user_images: JSON.stringify([{ filename: 'iso-a.png', name: 'iso-a.png', size: 6, url: '/api/uploads/iso-a.png' }]),
  });

  const runA = makeRun('iso-run-a', { updated_at: 10_000 });
  const runB = makeRun('iso-run-b', { updated_at: 20_000, user_notes: 'B initial', synced_user_notes: 'B initial' });

  const { server, baseUrl } = await startTestServer();
  try {
    // 1. Patch Run A supplements
    const r1 = await fetch(`${baseUrl}/api/runs/${runA.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_notes: 'A 专属补充',
        user_images: [{ filename: 'iso-a.png', name: 'A图.png' }],
        user_attachments: [{ filename: 'iso-a.md' }],
      }),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.ok, true);
    assert.equal(d1.run.user_notes, 'A 专属补充');
    assert.equal(d1.run.context_revision, 1);
    assert.equal(d1.run.updated_at, 10_000, 'PATCH /context must preserve updated_at');
    assert.equal(d1.run.user_images.length, 1);
    assert.equal(d1.run.user_images[0].url, '/api/uploads/iso-a.png');
    assert.equal(d1.run.user_attachments.length, 1);
    assert.equal(d1.run.user_attachments[0].name, 'A文档.md');

    // 2. Patch ONLY Run A notes — preserves Run A images & attachments, increments revision to 2
    const r2 = await fetch(`${baseUrl}/api/runs/${runA.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_notes: 'A 第二版补充' }),
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.run.user_notes, 'A 第二版补充');
    assert.equal(d2.run.context_revision, 2);
    assert.equal(d2.run.verdict_revision, 0);
    assert.equal(d2.run.user_images.length, 1);
    assert.equal(d2.run.user_attachments.length, 1);

    // 2b. Manual PATCH /verdict increments verdict_revision independently while preserving updated_at & context_revision
    const rv1 = await fetch(`${baseUrl}/api/runs/${runA.id}/verdict`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verdict: 'pass' }),
    });
    assert.equal(rv1.status, 200);
    const dv1 = await rv1.json();
    assert.equal(dv1.run.test_verdict, 'pass');
    assert.equal(dv1.run.verdict_revision, 1);
    assert.equal(dv1.run.context_revision, 2);
    assert.equal(dv1.run.runtime_revision, 0, 'pure verdict PATCH must not bump runtime_revision');
    assert.equal(dv1.run.updated_at, 10_000);

    const rv2 = await fetch(`${baseUrl}/api/runs/${runA.id}/verdict`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verdict: '' }),
    });
    assert.equal(rv2.status, 200);
    const dv2 = await rv2.json();
    assert.equal(dv2.run.test_verdict, '');
    assert.equal(dv2.run.verdict_revision, 2);
    assert.equal(dv2.run.context_revision, 2);
    assert.equal(dv2.run.runtime_revision, 0);
    assert.equal(dv2.run.updated_at, 10_000);

    // 2c. Server monotonic invariants on updateRunRecord:
    //     - runtime updates & preserveUpdatedAt empty broadcasts bump runtime_revision
    //     - explicit stale revision values are clamped and can NEVER decrease any revision axis
    const afterStatus = db.updateRunRecord(runA.id, { status: 'completed' });
    assert.equal(afterStatus.runtime_revision, 1);
    assert.equal(afterStatus.context_revision, 2);
    assert.equal(afterStatus.verdict_revision, 2);

    const afterPreserveBroadcast = db.updateRunRecord(runA.id, {}, { preserveUpdatedAt: true });
    assert.equal(afterPreserveBroadcast.runtime_revision, 2);
    assert.equal(afterPreserveBroadcast.updated_at, afterStatus.updated_at);

    const afterStaleVerdictOnly = db.updateRunRecord(runA.id, { verdict_revision: 1 });
    assert.equal(afterStaleVerdictOnly.verdict_revision, 2, 'explicit lower verdict_revision must be clamped');
    assert.equal(afterStaleVerdictOnly.runtime_revision, 2, 'verdict_revision-only write must not bump runtime_revision');

    const afterStaleAllAxes = db.updateRunRecord(runA.id, {
      status: 'waiting_review',
      runtime_revision: 0,
      context_revision: 0,
      verdict_revision: 0,
    });
    assert.equal(afterStaleAllAxes.runtime_revision, 3, 'runtime_revision must strictly advance even with explicit 0');
    assert.equal(afterStaleAllAxes.context_revision, 2, 'context_revision must never regress');
    assert.equal(afterStaleAllAxes.verdict_revision, 2, 'verdict_revision must never regress');

    // 2d. Global SSE /api/runs/stream subscribes before hello and emits 3-axis revisions on run_status
    const sseController = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/runs/stream`, { signal: sseController.signal });
    assert.equal(sseResp.status, 200);
    const sseReader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const readUntil = async (predicate) => {
      const deadline = Date.now() + 3000;
      while (!predicate(sseBuf)) {
        if (Date.now() > deadline) throw new Error(`SSE timeout, received:\n${sseBuf}`);
        const { value, done } = await sseReader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
      }
    };
    try {
      await readUntil((buf) => buf.includes('event: hello'));
      streamHub.updateAndBroadcastRun(runA.id, { status: 'completed' });
      await readUntil((buf) => buf.includes('event: run_status') && buf.includes(runA.id));
      const statusMatch = sseBuf.match(/event: run_status\ndata: (.+)\n/);
      assert.ok(statusMatch, 'expected run_status SSE frame right after hello');
      const payload = JSON.parse(statusMatch[1]);
      assert.equal(payload.id, runA.id);
      assert.equal(payload.runtime_revision, 4);
      assert.equal(payload.context_revision, 2);
      assert.equal(payload.verdict_revision, 2);
    } finally {
      sseController.abort();
      await sseReader.cancel().catch(() => {});
    }

    // 3. Verify Run B & workitem_prefs are completely unaffected
    const freshB = streamHub.sanitizeRunForClient(db.getRunById(runB.id));
    assert.equal(freshB.user_notes, 'B initial');
    assert.deepEqual(freshB.user_images, []);
    assert.deepEqual(freshB.user_attachments, []);
    assert.equal(freshB.context_revision, 0);
    assert.equal(db.getWorkitemPrefs('wi-iso-1')?.user_notes, 'shared pre-run draft');

    // 4. Reject invalid payloads with 400 and unknown run with 404
    const rEmpty = await fetch(`${baseUrl}/api/runs/${runA.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(rEmpty.status, 400);

    const rBadCat = await fetch(`${baseUrl}/api/runs/${runA.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_images: ['iso-a.md'] }),
    });
    assert.equal(rBadCat.status, 400);

    const r404 = await fetch(`${baseUrl}/api/runs/does-not-exist/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_notes: 'x' }),
    });
    assert.equal(r404.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('computeWorkitemContextDelta isolates runs, handles >8 overflow, spawn failures, and concurrent edits', () => {
  const imgFiles = [];
  const attFiles = [];
  for (let i = 1; i <= 9; i++) {
    const img = `ov-img-${i}.png`;
    const doc = `ov-doc-${i}.md`;
    createUploadImage(img);
    createUploadAttachment(doc, `doc-${i}.md`, `content ${i}`);
    imgFiles.push(img);
    attFiles.push(doc);
  }

  // 1. 9 images + 9 attachments where first 8 were synced in turn 1 -> 9th stays pending
  const runOverflow = makeRun('ov-run', {
    user_notes: 'same note',
    user_images: JSON.stringify(imgFiles),
    user_attachments: JSON.stringify(attFiles),
    synced_user_notes: 'same note',
    synced_user_images: JSON.stringify(imgFiles.slice(0, 8)),
    synced_user_attachments: JSON.stringify(attFiles.slice(0, 8)),
  });
  // Mutating workitem_prefs does NOT pollute runOverflow's delta
  db.upsertWorkitemPrefs('wi-iso-1', { user_notes: 'completely different prefs note' });

  const delta = contextSync.computeWorkitemContextDelta(runOverflow);
  assert.equal(delta.latestNotes, 'same note');
  assert.equal(delta.notesChanged, false);
  assert.equal(delta.allImageFilenames.length, 9);
  assert.deepEqual(delta.newImageFilenames, ['ov-img-9.png']);
  assert.equal(delta.allAttachmentFilenames.length, 9);
  assert.deepEqual(delta.newAttachmentFilenames, ['ov-doc-9.md']);

  // 2. Spawn failure before onLaunched (`synced_user_notes = null`, `synced_user_images = '[]'`)
  const runSpawnFailed = makeRun('spawn-fail-run', {
    session_id: '',
    user_notes: 'must deliver on retry',
    user_images: JSON.stringify(['ov-img-1.png']),
    synced_user_notes: null,
    synced_user_images: '[]',
    synced_user_attachments: '[]',
  });
  const failDelta = contextSync.computeWorkitemContextDelta(runSpawnFailed);
  assert.equal(failDelta.notesChanged, true);
  assert.deepEqual(failDelta.newImageFilenames, ['ov-img-1.png']);

  // 3. Concurrent edit during launch: committing synced_user_notes='v1' does NOT overwrite newer user_notes='v2'
  const runConcurrent = makeRun('concurrent-run', {
    user_notes: 'v1',
    synced_user_notes: '',
  });
  db.updateRunContextRecord(runConcurrent.id, { user_notes: 'v2' });
  db.updateRunRecord(runConcurrent.id, { synced_user_notes: 'v1' });
  const afterConcurrent = db.getRunById(runConcurrent.id);
  assert.equal(afterConcurrent.user_notes, 'v2');
  assert.equal(afterConcurrent.synced_user_notes, 'v1');
  assert.equal(contextSync.computeWorkitemContextDelta(afterConcurrent).notesChanged, true);
});

test('Storage GC preserves uploads referenced ONLY by unsynced run drafts and releases them on run delete', async () => {
  const draftImg = createUploadImage('gc-draft-only.png');
  const draftDoc = createUploadAttachment('gc-draft-only.md', 'gc-doc.md', 'important spec', true);
  fs.writeFileSync(`${draftDoc}.extracted.md`, 'important spec', 'utf8');

  // Make file older than 30m grace window so GC would delete it if unreferenced
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const p of [draftImg, draftDoc, `${draftDoc}.meta.json`, `${draftDoc}.extracted.md`]) {
    fs.utimesSync(p, oldTime, oldTime);
  }

  const runDraftOnly = makeRun('gc-draft-run', {
    user_images: JSON.stringify([{ filename: 'gc-draft-only.png', name: 'gc.png', size: 6, url: '/api/uploads/gc-draft-only.png' }]),
    user_attachments: JSON.stringify([{ filename: 'gc-draft-only.md', name: 'gc-doc.md', ext: 'md', size: 14, charCount: 14 }]),
    synced_user_images: '[]',
    synced_user_attachments: '[]',
  });

  assert.equal(db.isUploadFilenameReferenced('gc-draft-only.png'), true);
  assert.equal(db.isUploadFilenameReferenced('gc-draft-only.md'), true);
  assert.equal(supplements.hasRunSupplements(runDraftOnly), true);

  const cleanResult = await storageService.cleanupStorage({ uploads: true });
  assert.equal(cleanResult.removedUploads, 0);
  assert.equal(fs.existsSync(draftImg), true, 'unsynced run draft image must NOT be garbage collected');
  assert.equal(fs.existsSync(draftDoc), true, 'unsynced run draft doc must NOT be garbage collected');
  assert.equal(fs.existsSync(`${draftDoc}.meta.json`), true, 'doc sidecar must remain intact');

  // After deleting the run, the files become unreferenced and are reclaimed cleanly
  db.deleteRunRecord(runDraftOnly.id);
  assert.equal(db.isUploadFilenameReferenced('gc-draft-only.png'), false);
  assert.equal(db.isUploadFilenameReferenced('gc-draft-only.md'), false);
  const cleanAfterDelete = await storageService.cleanupStorage({ uploads: true });
  assert.ok(cleanAfterDelete.removedUploads >= 2);
  assert.equal(fs.existsSync(draftImg), false);
  assert.equal(fs.existsSync(draftDoc), false);
});

test('Legacy v0.6.2 -> v0.6.3 atomic DB migration pins run supplements & text baseline and stays idempotent on restart', () => {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-legacy-v062-'));
  try {
    const distDbUrl = pathToFileURL(path.join(distDir, 'db/index.js')).href;
    const distContextUrl = pathToFileURL(path.join(distDir, 'runners/context-sync.js')).href;
    const distConfigUrl = pathToFileURL(path.join(distDir, 'config.js')).href;
    const rawDbPath = path.join(legacyDir, 'workbench.db');

    // Seed a pre-v0.6.3 database WITHOUT user_images, user_attachments, or context_revision
    const raw = new DatabaseSync(rawDbPath);
    raw.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, workitem_id TEXT NOT NULL, workitem_serial TEXT NOT NULL,
        workitem_subject TEXT NOT NULL, workitem_type TEXT NOT NULL DEFAULT 'Task',
        repo_id TEXT NOT NULL, runner TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
        effort TEXT NOT NULL DEFAULT '', actual_model TEXT NOT NULL DEFAULT '',
        actual_effort TEXT NOT NULL DEFAULT '', last_usage TEXT NOT NULL DEFAULT '{}',
        permission_mode TEXT NOT NULL DEFAULT 'workspace', workspace_mode TEXT NOT NULL DEFAULT 'worktree',
        workspace_root_path TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL, status TEXT NOT NULL, branch_name TEXT NOT NULL DEFAULT '',
        base_branch TEXT NOT NULL DEFAULT '', worktree_path TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '', user_notes TEXT NOT NULL DEFAULT '',
        synced_user_notes TEXT, synced_user_images TEXT, synced_user_attachments TEXT,
        synced_yunxiao_state TEXT, cross_state TEXT NOT NULL DEFAULT '',
        repo_common_dir TEXT NOT NULL DEFAULT '', test_env_id TEXT NOT NULL DEFAULT '',
        test_env_name TEXT NOT NULL DEFAULT '', test_verdict TEXT NOT NULL DEFAULT '',
        test_verdict_source TEXT NOT NULL DEFAULT '', test_executed_at INTEGER NOT NULL DEFAULT 0,
        test_env_snapshot TEXT NOT NULL DEFAULT '', test_env_updated_at INTEGER NOT NULL DEFAULT 0,
        retest_of_run_id TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '', mr_url TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    const tenImgs = Array.from({ length: 10 }, (_, idx) => `leg-${idx + 1}.png`);
    // Run 1: established CLI session, synced_user_notes NULL (old pre-synced_user_notes row), 10 synced images
    raw
      .prepare(
        `INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, session_id, user_notes, synced_user_notes, synced_user_images, synced_user_attachments, created_at, updated_at)
         VALUES ('leg-established', 'wi-leg', 'L-1', 'Legacy established', '__testcase_scratch__', 'codex', 'execute', 'waiting_review', 'cli-sess-1', 'old req text', NULL, ?, '[]', 1000, 1000)`
      )
      .run(JSON.stringify(tenImgs));
    // Run 2: never launched CLI session (`session_id = ''`), synced_user_notes NULL
    raw
      .prepare(
        `INSERT INTO runs (id, workitem_id, workitem_serial, workitem_subject, repo_id, runner, mode, status, session_id, user_notes, synced_user_notes, synced_user_images, synced_user_attachments, created_at, updated_at)
         VALUES ('leg-unlaunched', 'wi-leg', 'L-1', 'Legacy unlaunched', '__testcase_scratch__', 'codex', 'execute', 'failed', '', 'pending first launch', NULL, '[]', '[]', 2000, 2000)`
      )
      .run();
    raw.close();

    // First init performs atomic migration
    const step1 = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const cfg = await import(${JSON.stringify(distConfigUrl)});
      fs.mkdirSync(cfg.UPLOADS_DIR, { recursive: true });
      for (let i = 1; i <= 10; i++) {
        fs.writeFileSync(path.join(cfg.UPLOADS_DIR, 'leg-' + i + '.png'), Buffer.from([1, 2, 3]));
      }
      const dbMod = await import(${JSON.stringify(distDbUrl)});
      const csMod = await import(${JSON.stringify(distContextUrl)});

      const r1 = dbMod.getRunById('leg-established');
      assert.equal(r1.synced_user_notes, 'old req text', 'legacy established run gets synced_user_notes baseline');
      assert.equal(r1.runtime_revision, 0, 'legacy run initializes runtime_revision to 0');
      assert.equal(r1.context_revision, 0, 'legacy run initializes context_revision to 0');
      assert.equal(r1.verdict_revision, 0, 'legacy run initializes verdict_revision to 0');
      assert.equal(JSON.parse(r1.user_images).length, 10, 'legacy run pins all 10 images into user_images');
      assert.equal(csMod.computeWorkitemContextDelta(r1).notesChanged, false);

      // First edit on migrated legacy run MUST trigger notesChanged = true!
      const r1Edited = dbMod.updateRunContextRecord('leg-established', { user_notes: 'updated req text' });
      assert.equal(csMod.computeWorkitemContextDelta(r1Edited).notesChanged, true);

      // Simulate handoff shrinking synced_user_images to 8 -> user_images still keeps all 10, remaining 2 stay pending!
      dbMod.updateRunRecord('leg-established', {
        synced_user_images: JSON.stringify(Array.from({ length: 8 }, (_, idx) => 'leg-' + (idx + 1) + '.png')),
      });
      const r1AfterHandoff = dbMod.getRunById('leg-established');
      const dAfterHandoff = csMod.computeWorkitemContextDelta(r1AfterHandoff);
      assert.equal(dAfterHandoff.allImageFilenames.length, 10);
      assert.deepEqual(dAfterHandoff.newImageFilenames, ['leg-9.png', 'leg-10.png']);

      // Unlaunched run keeps synced_user_notes = NULL so retry delivers its notes
      const r2 = dbMod.getRunById('leg-unlaunched');
      assert.equal(r2.synced_user_notes, null);
      assert.equal(csMod.computeWorkitemContextDelta(r2).notesChanged, true);

      // Create a post-upgrade run with session_id already set and synced_user_notes = NULL (edge case)
      // to verify second restart does NOT re-run one-time synced_user_notes backfill
      dbMod.createRunRecord({
        ...r2,
        id: 'post-upgrade-null',
        session_id: 'sess-post',
        user_notes: 'new unconfirmed note',
        synced_user_notes: null,
      });
    `;
    const env = { ...process.env, CODEUP_DATA_DIR: legacyDir };
    delete env.CODEUP_DB_PATH;
    execFileSync(process.execPath, ['--input-type=module', '-e', step1], { env, stdio: 'pipe' });

    // Second init asserts idempotency
    const step2 = `
      import assert from 'node:assert/strict';
      const dbMod = await import(${JSON.stringify(distDbUrl)});
      assert.equal(dbMod.getRunById('leg-established').user_notes, 'updated req text');
      assert.equal(dbMod.getRunById('leg-unlaunched').synced_user_notes, null);
      assert.equal(
        dbMod.getRunById('post-upgrade-null').synced_user_notes,
        null,
        'subsequent restarts must NOT re-run one-time synced_user_notes backfill'
      );
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', step2], { env, stdio: 'pipe' });
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});
