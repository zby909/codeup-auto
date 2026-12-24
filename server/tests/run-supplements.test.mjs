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

test('v0.6.4: PATCH /context atomic multi-tab deltas & base_user_notes 409 conflict, batch sanitizeRunsForClient, and run-assets screenshots preservation', async () => {
  createUploadImage('mt-x.png');
  createUploadImage('mt-y.png');
  createUploadImage('mt-z.png');
  createUploadAttachment('mt-doc1.md', 'doc1.md', 'one', true);
  createUploadAttachment('mt-doc2.md', 'doc2.md', 'two', true);

  const run = makeRun('mt-delta-run', {
    repo_id: 'repo-bound-1',
    status: 'completed',
    user_notes: 'initial text',
    user_images: JSON.stringify([{ filename: 'mt-x.png', name: 'x.png', size: 6, url: '/api/uploads/mt-x.png' }]),
    user_attachments: '[]',
  });

  const { server, baseUrl } = await startTestServer();
  try {
    // 1. Two tabs concurrently append different images via `add_images` -> both preserved losslessly!
    const [rTabA, rTabB] = await Promise.all([
      fetch(`${baseUrl}/api/runs/${run.id}/context`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ add_images: [{ filename: 'mt-y.png', name: 'y.png' }] }),
      }),
      fetch(`${baseUrl}/api/runs/${run.id}/context`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ add_images: [{ filename: 'mt-z.png', name: 'z.png' }] }),
      }),
    ]);
    assert.equal(rTabA.status, 200);
    assert.equal(rTabB.status, 200);
    const afterImgs = streamHub.sanitizeRunForClient(db.getRunById(run.id));
    assert.deepEqual(
      afterImgs.user_images.map((i) => i.filename).sort(),
      ['mt-x.png', 'mt-y.png', 'mt-z.png'],
      'concurrent add_images must never silently overwrite each other'
    );

    // 2. Atomic remove_image_filenames & add/remove attachments
    const rRm = await fetch(`${baseUrl}/api/runs/${run.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remove_image_filenames: ['mt-x.png'],
        add_attachments: [{ filename: 'mt-doc1.md' }, { filename: 'mt-doc2.md' }],
      }),
    });
    assert.equal(rRm.status, 200);
    const dRm = await rRm.json();
    assert.deepEqual(
      dRm.run.user_images.map((i) => i.filename).sort(),
      ['mt-y.png', 'mt-z.png']
    );
    assert.deepEqual(
      dRm.run.user_attachments.map((a) => a.filename).sort(),
      ['mt-doc1.md', 'mt-doc2.md']
    );

    // 3. Text edit with matching base_user_notes succeeds even after image/attachment bumps
    const rNotesB = await fetch(`${baseUrl}/api/runs/${run.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_notes: 'Tab B edit', base_user_notes: 'initial text' }),
    });
    assert.equal(rNotesB.status, 200);

    // 4. Stale Tab A text edit with outdated base_user_notes returns 409 conflict + latest run without clobbering Tab B
    const rNotesA = await fetch(`${baseUrl}/api/runs/${run.id}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_notes: 'Tab A edit', base_user_notes: 'initial text' }),
    });
    assert.equal(rNotesA.status, 409);
    const dConflict = await rNotesA.json();
    assert.equal(dConflict.conflict, true);
    assert.equal(dConflict.run.user_notes, 'Tab B edit');
    assert.equal(db.getRunById(run.id).user_notes, 'Tab B edit');

    // 5. Batch sanitizeRunsForClient matches single sanitizeRunForClient
    const batch = streamHub.sanitizeRunsForClient([db.getRunById(run.id)]);
    assert.equal(batch.length, 1);
    assert.deepEqual(batch[0], streamHub.sanitizeRunForClient(db.getRunById(run.id)));

    // 6. Default Storage Cleanup preserves run-assets/<runId>/screenshots/ for active SQLite runs while pruning ephemeral children
    const assetDir = path.join(config.RUN_ASSETS_DIR, run.id);
    const shotsDir = path.join(assetDir, 'screenshots');
    const tempImgsDir = path.join(assetDir, 'images');
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.mkdirSync(tempImgsDir, { recursive: true });
    const proofPng = path.join(shotsDir, '01-proof.png');
    const tempPng = path.join(tempImgsDir, 'user-t1.png');
    fs.writeFileSync(proofPng, Buffer.from([1, 2, 3, 4]));
    fs.writeFileSync(tempPng, Buffer.from([5, 6, 7, 8]));

    const cleanRes = await storageService.cleanupStorage({ runAssets: true });
    assert.equal(cleanRes.removedRunAssets, 1);
    assert.equal(fs.existsSync(tempPng), false, 'ephemeral run temp images should be pruned');
    assert.equal(fs.existsSync(proofPng), true, 'run verification screenshots MUST be preserved while run exists');

    // After deleting the run and aging past grace period, orphaned screenshots dir IS reclaimed
    db.deleteRunRecord(run.id);
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(assetDir, oldTime, oldTime);
    const cleanAfterDel = await storageService.cleanupStorage({ runAssets: true });
    assert.equal(cleanAfterDel.removedRunAssets, 1);
    assert.equal(fs.existsSync(assetDir), false, 'orphaned run-assets dir should be cleaned after run deletion');

    // 7. V064-01 (P0): Symlink / Windows Junction at `run-assets/<runId>` MUST NEVER be traversed or deleted!
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-ext-victim-'));
    const victimFile = path.join(externalDir, 'precious-data.txt');
    fs.writeFileSync(victimFile, 'DO NOT DELETE ME', 'utf8');
    const symlinkRun = makeRun('sym-asset-run', {
      repo_id: 'repo-bound-1',
      status: 'completed',
    });
    const symlinkAssetPath = path.join(config.RUN_ASSETS_DIR, symlinkRun.id);
    fs.mkdirSync(config.RUN_ASSETS_DIR, { recursive: true });
    fs.symlinkSync(externalDir, symlinkAssetPath, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const cleanSym = await storageService.cleanupStorage({ runAssets: true });
      assert.equal(cleanSym.removedRunAssets, 0);
      assert.equal(
        fs.existsSync(victimFile),
        true,
        'external files behind a run-assets junction/symlink MUST NEVER be deleted'
      );
      assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO NOT DELETE ME');

      // R2-01a: `cleanupRunDiskAssets` on a junctioned `<runId>` MUST NEVER traverse or delete external target!
      contextSync.cleanupRunDiskAssets(symlinkRun.id);
      assert.equal(fs.existsSync(victimFile), true, 'cleanupRunDiskAssets must NOT delete external target behind junction');

      // Also verify an orphaned symlinked directory aged past 30-min grace period is NEVER followed or deleted
      db.deleteRunRecord(symlinkRun.id);
      try {
        fs.utimesSync(externalDir, oldTime, oldTime);
      } catch {
        // ignore if OS disallows utimes on temp dir
      }
      const cleanOrphanSym = await storageService.cleanupStorage({ runAssets: true });
      assert.equal(cleanOrphanSym.removedRunAssets, 0);
      assert.equal(fs.lstatSync(symlinkAssetPath).isSymbolicLink(), true, 'orphan junction link itself stays untouched');
      assert.equal(fs.existsSync(victimFile), true, 'orphaned junction/symlink target MUST stay untouched');
    } finally {
      try {
        fs.unlinkSync(symlinkAssetPath);
      } catch {
        // ignore
      }
      fs.rmSync(externalDir, { recursive: true, force: true });
    }

    // 7b. R2-01b: Non-directory top-level orphan file in `run-assets/` aged past grace period MUST be protected
    const strayTopFile = path.join(config.RUN_ASSETS_DIR, 'stray-note.txt');
    fs.writeFileSync(strayTopFile, 'keep top-level non-dir file', 'utf8');
    fs.utimesSync(strayTopFile, oldTime, oldTime);
    try {
      const scanStray = await storageService.getStorageOverview();
      assert.equal(scanStray.runAssets.cleanableCount, 0, 'non-directory top-level run-assets entry must be protected');
      assert.ok(scanStray.runAssets.protectedCount >= 1);
      const cleanStray = await storageService.cleanupStorage({ runAssets: true });
      assert.equal(cleanStray.removedRunAssets, 0);
      assert.equal(fs.existsSync(strayTopFile), true, 'non-directory top-level file must NOT be deleted');
    } finally {
      try {
        fs.unlinkSync(strayTopFile);
      } catch {
        // ignore
      }
    }

    // 7c. R2-01c: Symlinked / Junctioned `RUN_ASSETS_DIR` ROOT ITSELF must block BOTH
    //     `sweepStaleRunnerTempFiles()` AND `cleanupRunDiskAssets()` from deleting external subdirs!
    const rootVictimBase = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-root-victim-'));
    const rootFakeData = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-root-data-'));
    const rootVictimRunDir = path.join(rootVictimBase, 'victim-run-1');
    fs.mkdirSync(rootVictimRunDir, { recursive: true });
    const rootVictimPrompt = path.join(rootVictimRunDir, 'pi-prompt-999.md');
    const rootVictimData = path.join(rootVictimRunDir, 'precious.txt');
    fs.writeFileSync(rootVictimPrompt, 'do not sweep outside root', 'utf8');
    fs.writeFileSync(rootVictimData, 'do not delete outside root', 'utf8');
    const linkedAssetsRoot = path.join(rootFakeData, 'run-assets');
    // Pre-write valid .data-owner.json so child process boots cleanly and actually exercises cleanupRunDiskAssets()
    const childDbPath = path.join(rootFakeData, 'workbench.db');
    fs.writeFileSync(
      path.join(rootFakeData, '.data-owner.json'),
      JSON.stringify({ dbPath: childDbPath, createdAt: Date.now() }),
      'utf8'
    );
    fs.symlinkSync(rootVictimBase, linkedAssetsRoot, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const sweepRes = contextSync.sweepStaleRunnerTempFiles(linkedAssetsRoot);
      assert.equal(sweepRes.removed, 0, 'sweepStaleRunnerTempFiles must refuse symlinked/junctioned assetsRoot');
      assert.equal(fs.existsSync(rootVictimPrompt), true, 'external temp file behind root junction must remain intact');

      const distContextSyncUrl = pathToFileURL(path.join(distDir, 'runners/context-sync.js')).href;
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const cs = await import(${JSON.stringify(distContextSyncUrl)}); cs.cleanupRunDiskAssets('victim-run-1');`,
        ],
        {
          env: { ...process.env, CODEUP_DATA_DIR: rootFakeData, CODEUP_DB_PATH: childDbPath },
          stdio: 'pipe',
        }
      );
      assert.equal(
        fs.existsSync(rootVictimData),
        true,
        'cleanupRunDiskAssets must NEVER delete external subdir when RUN_ASSETS_DIR root itself is a junction/symlink'
      );
    } finally {
      try {
        fs.unlinkSync(linkedAssetsRoot);
      } catch {
        // ignore
      }
      fs.rmSync(rootVictimBase, { recursive: true, force: true });
      fs.rmSync(rootFakeData, { recursive: true, force: true });
    }

    // 7d. R3-01 (P0): Symlinked / Junctioned `PI_SESSIONS_DIR` & `UPLOADS_DIR` roots MUST NEVER traverse or delete external files!
    const piExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-pi-victim-'));
    const upExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-up-victim-'));
    const batchFakeData = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-batch-roots-'));
    const old26h = new Date(Date.now() - 26 * 60 * 60 * 1000);
    const piVictimFile = path.join(piExtDir, 'stranger-session.jsonl');
    const upVictimFile = path.join(upExtDir, 'stranger-upload.png');
    fs.writeFileSync(piVictimFile, '{"keep":true}\n', 'utf8');
    fs.writeFileSync(upVictimFile, Buffer.from([1, 2, 3, 4]));
    fs.utimesSync(piVictimFile, old26h, old26h);
    fs.utimesSync(upVictimFile, old26h, old26h);
    const batchDbPath = path.join(batchFakeData, 'workbench.db');
    fs.writeFileSync(
      path.join(batchFakeData, '.data-owner.json'),
      JSON.stringify({ dbPath: batchDbPath, createdAt: Date.now() }),
      'utf8'
    );
    const linkedPiRoot = path.join(batchFakeData, 'pi-sessions');
    const linkedUpRoot = path.join(batchFakeData, 'uploads');
    fs.symlinkSync(piExtDir, linkedPiRoot, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(upExtDir, linkedUpRoot, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const distStorageUrl = pathToFileURL(path.join(distDir, 'storage/service.js')).href;
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const s = await import(${JSON.stringify(distStorageUrl)});
           const ov = await s.getStorageOverview();
           const res = await s.cleanupStorage({ piSessions: true, uploads: true });
           console.log(JSON.stringify({ ovPi: ov.piSessions.count, ovUp: ov.uploads.count, res }));`,
        ],
        {
          env: { ...process.env, CODEUP_DATA_DIR: batchFakeData, CODEUP_DB_PATH: batchDbPath },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
      assert.equal(parsed.ovPi, 0, 'junctioned PI_SESSIONS_DIR must scan 0 entries');
      assert.equal(parsed.ovUp, 0, 'junctioned UPLOADS_DIR must scan 0 entries');
      assert.equal(parsed.res.removedPiSessions, 0);
      assert.equal(parsed.res.removedUploads, 0);
      assert.ok(parsed.res.warnings.some((w) => /Pi 会话根目录/.test(w)));
      assert.ok(parsed.res.warnings.some((w) => /上传素材根目录/.test(w)));
      assert.equal(fs.existsSync(piVictimFile), true, 'external file behind PI_SESSIONS_DIR junction MUST remain intact');
      assert.equal(fs.existsSync(upVictimFile), true, 'external file behind UPLOADS_DIR junction MUST remain intact');
    } finally {
      try {
        fs.unlinkSync(linkedPiRoot);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(linkedUpRoot);
      } catch {
        // ignore
      }
      fs.rmSync(piExtDir, { recursive: true, force: true });
      fs.rmSync(upExtDir, { recursive: true, force: true });
      fs.rmSync(batchFakeData, { recursive: true, force: true });
    }

    // 7e. R3-02 (P1): Runtime asset writes (`copyUserImagesWithTracking` / `copyUserAttachmentsWithTracking`)
    //     MUST reject symlinked/junctioned `images/` or `attachments/` subdirectories BEFORE writing!
    const writeVictimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-write-victim-'));
    const safeWriteRunId = `run-write-guard-${Date.now()}`;
    const safeWriteRunDir = path.join(config.RUN_ASSETS_DIR, safeWriteRunId);
    fs.mkdirSync(safeWriteRunDir, { recursive: true });
    const linkedImgSubdir = path.join(safeWriteRunDir, 'images');
    const linkedAttSubdir = path.join(safeWriteRunDir, 'attachments');
    fs.symlinkSync(writeVictimDir, linkedImgSubdir, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(writeVictimDir, linkedAttSubdir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const dummyImg = 'guard-img-test.png';
      createUploadImage(dummyImg);
      assert.throws(
        () => contextSync.copyUserImagesWithTracking([dummyImg], safeWriteRunId, 't1'),
        /安全拦截/
      );
      const dummyAtt = 'guard-att-test.md';
      createUploadAttachment(dummyAtt, 'spec.md', '# guard');
      assert.throws(
        () => contextSync.copyUserAttachmentsWithTracking([dummyAtt], safeWriteRunId, 't1'),
        /安全拦截/
      );
      assert.deepEqual(
        fs.readdirSync(writeVictimDir),
        [],
        'no files may be written into external target behind symlinked images/attachments subdirs'
      );
    } finally {
      try {
        fs.unlinkSync(linkedImgSubdir);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(linkedAttSubdir);
      } catch {
        // ignore
      }
      fs.rmSync(safeWriteRunDir, { recursive: true, force: true });
      fs.rmSync(writeVictimDir, { recursive: true, force: true });
    }

    // 7f. R4-01 (P0): Single-file `uploadsRouter` endpoints (GET / preview / POST image / POST file / DELETE)
    //     MUST live-verify `UPLOADS_DIR` (both on startup-junction AND after runtime swap with ZERO stale cache!)
    const upRouteExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-uproute-victim-'));
    const upRouteData = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-uproute-data-'));
    const extPngPath = path.join(upRouteExtDir, 'stranger-pic.png');
    const extMdPath = path.join(upRouteExtDir, 'stranger-doc.md');
    fs.writeFileSync(extPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    fs.writeFileSync(extMdPath, '# external secret doc', 'utf8');
    const upRouteDbPath = path.join(upRouteData, 'workbench.db');
    fs.writeFileSync(
      path.join(upRouteData, '.data-owner.json'),
      JSON.stringify({ dbPath: upRouteDbPath, createdAt: Date.now() }),
      'utf8'
    );
    const upRouteDir = path.join(upRouteData, 'uploads');
    fs.mkdirSync(upRouteDir, { recursive: true });
    fs.writeFileSync(path.join(upRouteDir, 'legit-first.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    try {
      const distUploadsRouterUrl = pathToFileURL(path.join(distDir, 'routes/uploads.js')).href;
      const distSupplementsUrl = pathToFileURL(path.join(distDir, 'uploads/supplements.js')).href;
      const script = `
        import fs from 'node:fs';
        import path from 'node:path';
        import http from 'node:http';
        import express from 'express';
        const { uploadsRouter } = await import(${JSON.stringify(distUploadsRouterUrl)});
        const sup = await import(${JSON.stringify(distSupplementsUrl)});
        const app = express();
        app.use(express.json({ limit: '5mb' }));
        app.use('/api/uploads', uploadsRouter);
        app.use((err, _req, res, _next) => {
          res.status(err?.status || 500).json({ error: err?.message || 'err' });
        });
        const srv = http.createServer(app);
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const base = 'http://127.0.0.1:' + srv.address().port;
        try {
          // 1) Warm up with legit real UPLOADS_DIR (proving no stale cache survives runtime swap!)
          const beforeOk = Boolean(sup.resolveSafeImageUploadPath('legit-first.png'));
          // 2) Replace UPLOADS_DIR at runtime with a Junction pointing to external victim dir
          const uploadsDir = ${JSON.stringify(upRouteDir)};
          const extDir = ${JSON.stringify(upRouteExtDir)};
          fs.rmSync(uploadsDir, { recursive: true, force: true });
          fs.symlinkSync(extDir, uploadsDir, process.platform === 'win32' ? 'junction' : 'dir');
          const rGet = await fetch(base + '/api/uploads/stranger-pic.png');
          const rPrev = await fetch(base + '/api/uploads/file/stranger-doc.md/preview');
          const rDel = await fetch(base + '/api/uploads/stranger-pic.png', { method: 'DELETE' });
          const rPostImg = await fetch(base + '/api/uploads/image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', name: 'x.png' }),
          });
          const rPostFile = await fetch(base + '/api/uploads/file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'a.md', dataBase64: Buffer.from('# hi').toString('base64') }),
          });
          console.log(JSON.stringify({
            beforeOk,
            getStatus: rGet.status,
            prevStatus: rPrev.status,
            delStatus: rDel.status,
            postImgStatus: rPostImg.status,
            postFileStatus: rPostFile.status,
          }));
        } finally {
          await new Promise((r) => srv.close(r));
        }
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: path.resolve(distDir, '..'),
        env: { ...process.env, CODEUP_DATA_DIR: upRouteData, CODEUP_DB_PATH: upRouteDbPath },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const r = JSON.parse(out.trim().split(/\r?\n/).pop());
      assert.equal(r.beforeOk, true, 'real UPLOADS_DIR must work before swap');
      assert.equal(r.getStatus, 403, 'GET behind swapped UPLOADS_DIR junction must return 403');
      assert.equal(r.prevStatus, 404, 'preview behind swapped UPLOADS_DIR junction must return 404');
      assert.equal(r.delStatus, 403, 'DELETE behind swapped UPLOADS_DIR junction must return 403');
      assert.equal(r.postImgStatus, 403, 'POST /image behind swapped UPLOADS_DIR junction must return 403');
      assert.equal(r.postFileStatus, 403, 'POST /file behind swapped UPLOADS_DIR junction must return 403');
      assert.equal(fs.existsSync(extPngPath), true, 'external PNG behind UPLOADS_DIR junction must NEVER be deleted');
      assert.equal(fs.readFileSync(extMdPath, 'utf8'), '# external secret doc');
      assert.deepEqual(
        fs.readdirSync(upRouteExtDir).sort(),
        ['stranger-doc.md', 'stranger-pic.png'],
        'external dir contents must remain completely unchanged'
      );
    } finally {
      try {
        fs.unlinkSync(upRouteDir);
      } catch {
        // ignore
      }
      fs.rmSync(upRouteExtDir, { recursive: true, force: true });
      fs.rmSync(upRouteData, { recursive: true, force: true });
    }

    // 7g. R4-02 (P1): Final target file symlink / non-regular-file collision inside valid run-assets dir MUST be blocked!
    const runAssetsMod = await import(pathToFileURL(path.join(distDir, 'run-assets.js')).href);
    const workspacesMod = await import(pathToFileURL(path.join(distDir, 'runners/workspaces.js')).href);
    const fileVictimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-file-victim-'));
    const fileVictimTarget = path.join(fileVictimDir, 'protected-external.txt');
    fs.writeFileSync(fileVictimTarget, 'ORIGINAL_EXTERNAL_CONTENT', 'utf8');
    const finalFileRunId = `run-final-file-guard-${Date.now()}`;
    const verifiedRunDir = runAssetsMod.ensureVerifiedRunAssetsSubdir(finalFileRunId);
    const verifiedImgDir = runAssetsMod.ensureVerifiedRunAssetsSubdir(finalFileRunId, 'images');
    const makeCollisionLink = (linkPath) => {
      try {
        fs.symlinkSync(fileVictimTarget, linkPath, 'file');
      } catch {
        // Windows non-elevated fallback: directory junction is still a real symlink (`lstat.isSymbolicLink() === true`)
        fs.symlinkSync(fileVictimDir, linkPath, 'junction');
      }
    };
    const wsLinkPath = path.join(verifiedRunDir, 'workspace.code-workspace');
    const piPromptLinkPath = path.join(verifiedRunDir, 'pi-prompt-1.md');
    const agyPlanLinkPath = path.join(verifiedRunDir, 'agy-plan-settings.json');
    const imgDestLinkPath = path.join(verifiedImgDir, 't1-1-guard-img-test.png');
    makeCollisionLink(wsLinkPath);
    makeCollisionLink(piPromptLinkPath);
    makeCollisionLink(agyPlanLinkPath);
    makeCollisionLink(imgDestLinkPath);
    try {
      const dummyImg2 = 'guard-img-test.png';
      createUploadImage(dummyImg2);
      assert.throws(
        () => runAssetsMod.writeVerifiedRunAssetFile(verifiedRunDir, 'pi-prompt-1.md', 'overwrite'),
        /安全拦截/
      );
      assert.throws(
        () => runAssetsMod.writeVerifiedRunAssetFile(verifiedRunDir, 'agy-plan-settings.json', '{}'),
        /安全拦截/
      );
      assert.throws(
        () => contextSync.copyUserImagesWithTracking([dummyImg2], finalFileRunId, 't1'),
        /安全拦截/
      );
      const fakeWsRun = makeRun(finalFileRunId, {
        repo_id: 'repo-bound-1',
        worktree_path: verifiedRunDir,
        status: 'waiting_review',
      });
      assert.throws(() => workspacesMod.generateRunVsCodeWorkspaceFile(fakeWsRun), /安全拦截/);
      assert.equal(
        fs.readFileSync(fileVictimTarget, 'utf8'),
        'ORIGINAL_EXTERNAL_CONTENT',
        'external file behind target symlink MUST NEVER be overwritten'
      );
    } finally {
      for (const lp of [wsLinkPath, piPromptLinkPath, agyPlanLinkPath, imgDestLinkPath]) {
        try {
          fs.unlinkSync(lp);
        } catch {
          // ignore
        }
      }
      fs.rmSync(verifiedRunDir, { recursive: true, force: true });
      fs.rmSync(fileVictimDir, { recursive: true, force: true });
    }

    // 7h. R5-02 + P2-22: Codex / Pi async read & REAL delayed-retry unlink MUST live-verify managed dir on EVERY retry!
    const detectMod = await import(pathToFileURL(path.join(distDir, 'runners/detect.js')).href);
    const asyncExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-r502-victim-'));
    const asyncExtCodexFile = path.join(asyncExtDir, 'codex-last-1-999.txt');
    fs.writeFileSync(asyncExtCodexFile, 'EXTERNAL_SECRET_FILE', 'utf8');
    const r502RunId = `run-r502-async-${Date.now()}`;
    const r502RunDir = runAssetsMod.ensureVerifiedRunAssetsSubdir(r502RunId);
    const codexFname = 'codex-last-1-999.txt';
    const legitCodexPath = runAssetsMod.prepareVerifiedRunAssetFilePath(r502RunId, codexFname);
    fs.writeFileSync(legitCodexPath, 'legit codex summary', 'utf8');
    assert.equal(runAssetsMod.readVerifiedRunAssetText(r502RunId, codexFname), 'legit codex summary');
    try {
      // P2-22: Attempt 1 passes verification on REAL dir, hits transient EBUSY (scheduling delayed retry!),
      // then run dir is swapped to a Junction BEFORE the delayed retry fires!
      let verifyCalls = 0;
      let unlinkCalls = 0;
      const firstResult = detectMod.removeFileWithRetry(legitCodexPath, {
        scheduleRetries: true,
        retryDelaysMs: [15],
        verifyBeforeUnlink: () => {
          verifyCalls += 1;
          return runAssetsMod.resolveVerifiedRunAssetFilePath(r502RunId, codexFname);
        },
        unlinkFn: () => {
          unlinkCalls += 1;
          throw Object.assign(new Error('simulated Windows file lock'), { code: 'EBUSY' });
        },
      });
      assert.equal(firstResult, false, 'attempt 1 EBUSY must return false and schedule delayed retry');
      assert.equal(verifyCalls, 1);
      assert.equal(unlinkCalls, 1);

      // Swap parent run dir to a Junction pointing to external dir BEFORE the 15ms retry timer fires!
      fs.rmSync(r502RunDir, { recursive: true, force: true });
      fs.symlinkSync(asyncExtDir, r502RunDir, process.platform === 'win32' ? 'junction' : 'dir');

      assert.equal(
        runAssetsMod.readVerifiedRunAssetText(r502RunId, codexFname),
        null,
        'R5-02: readVerifiedRunAssetText MUST refuse to read file when run dir was swapped to Junction'
      );
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        verifyCalls,
        2,
        'P2-22: delayed retry timer MUST actually fire and re-invoke verifyBeforeUnlink'
      );
      assert.equal(
        unlinkCalls,
        1,
        'P2-22: attempt 2 verification returned null, so unlinkFn MUST NOT be called again'
      );
      assert.equal(
        fs.existsSync(asyncExtCodexFile),
        true,
        'R5-02: removeFileWithRetry delayed retry MUST NEVER delete external file behind swapped Junction'
      );
      assert.equal(fs.readFileSync(asyncExtCodexFile, 'utf8'), 'EXTERNAL_SECRET_FILE');
    } finally {
      try {
        fs.unlinkSync(r502RunDir);
      } catch {
        // ignore
      }
      fs.rmSync(asyncExtDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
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
