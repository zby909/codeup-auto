import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, ensureDataDirOwner, ensureDataDirs, normalizePathForCompare } from '../config.js';
import { extractFilenamesFromUploadJson } from '../uploads/supplements.js';

ensureDataDirs();

const dbPath = DB_PATH;
// Check data directory ownership BEFORE `new DatabaseSync(dbPath)` can create an empty DB file!
// This ensures a rejected startup NEVER leaves an empty `workbench.db` behind that a second launch
// would mistakenly treat as a pre-existing legacy database.
const dbExistedBeforeOpen = fs.existsSync(dbPath);
const initialOwnerCheck = ensureDataDirOwner(dbPath, { dbExistedBeforeOpen });
if (!initialOwnerCheck.ok) {
  throw new Error(
    `数据目录归属校验失败：${initialOwnerCheck.ownerDbPath}，已阻止打开或创建数据库 ${dbPath}`
  );
}

export function getDbPath(): string {
  return dbPath;
}

export function didDbExistBeforeOpen(): boolean {
  return dbExistedBeforeOpen;
}

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');

function safeRollback(): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Ignore rollback error if SQLite already auto-aborted the transaction so the original error surfaces
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS repos (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    local_path TEXT NOT NULL,
    base_branch TEXT NOT NULL DEFAULT 'develop',
    branch_prefix TEXT NOT NULL DEFAULT 'ai/',
    check_command TEXT NOT NULL DEFAULT '',
    codeup_repo_id TEXT NOT NULL DEFAULT '',
    extra_rules TEXT NOT NULL DEFAULT '',
    worktree_deps_mode TEXT NOT NULL DEFAULT 'auto',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    workitem_id TEXT NOT NULL,
    workitem_serial TEXT NOT NULL,
    workitem_subject TEXT NOT NULL,
    workitem_type TEXT NOT NULL DEFAULT '',
    repo_id TEXT NOT NULL,
    runner TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    branch_name TEXT NOT NULL DEFAULT '',
    base_branch TEXT NOT NULL DEFAULT 'develop',
    worktree_path TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    user_notes TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    mr_url TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_run_events_run_id ON run_events (run_id, seq);
  CREATE INDEX IF NOT EXISTS idx_runs_workitem ON runs (workitem_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS local_tasks (
    id TEXT PRIMARY KEY,
    serial_number TEXT NOT NULL,
    subject TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'Task',
    status_name TEXT NOT NULL DEFAULT '待处理',
    priority TEXT NOT NULL DEFAULT '中',
    pinned INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workitem_prefs (
    workitem_id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL DEFAULT '',
    base_branch TEXT NOT NULL DEFAULT '',
    runner TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    permission_mode TEXT NOT NULL DEFAULT '',
    user_notes TEXT NOT NULL DEFAULT '',
    user_images TEXT NOT NULL DEFAULT '[]',
    user_attachments TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS yunxiao_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    domain TEXT NOT NULL DEFAULT 'https://openapi-rdc.aliyuncs.com',
    token TEXT NOT NULL DEFAULT '',
    org_id TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '',
    sprint_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS test_env_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    browser_mode TEXT NOT NULL DEFAULT 'fresh_headed',
    cdp_port INTEGER NOT NULL DEFAULT 9222,
    auth_type TEXT NOT NULL DEFAULT 'none',
    storage_entries TEXT NOT NULL DEFAULT '[]',
    login_url TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    password TEXT NOT NULL DEFAULT '',
    extra_notes TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS run_followup_queue (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_run_followup_queue_run
    ON run_followup_queue (run_id, sort_order ASC, created_at ASC);

  CREATE TABLE IF NOT EXISTS run_bugs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    workitem_id TEXT NOT NULL DEFAULT '',
    profile_id TEXT NOT NULL DEFAULT '',
    org_id TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '',
    bug_id TEXT NOT NULL,
    serial_number TEXT NOT NULL,
    subject TEXT NOT NULL,
    web_url TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE(run_id, profile_id, org_id, bug_id)
  );

  CREATE INDEX IF NOT EXISTS idx_run_bugs_run_id
    ON run_bugs (run_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_run_bugs_workitem_id
    ON run_bugs (workitem_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS run_workspaces (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL DEFAULT '',
    repo_name TEXT NOT NULL DEFAULT '',
    source_path TEXT NOT NULL DEFAULT '',
    is_git INTEGER NOT NULL DEFAULT 1,
    role TEXT NOT NULL DEFAULT 'primary',
    access TEXT NOT NULL DEFAULT 'write',
    workspace_mode TEXT NOT NULL DEFAULT 'worktree',
    worktree_path TEXT NOT NULL DEFAULT '',
    branch_name TEXT NOT NULL DEFAULT '',
    base_branch TEXT NOT NULL DEFAULT '',
    repo_common_dir TEXT NOT NULL DEFAULT '',
    mr_url TEXT NOT NULL DEFAULT '',
    delivery_status TEXT NOT NULL DEFAULT 'pending',
    delivered_head_oid TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_run_workspaces_run_id
    ON run_workspaces (run_id, sort_order ASC, created_at ASC);

  CREATE INDEX IF NOT EXISTS idx_run_workspaces_wt_path
    ON run_workspaces (worktree_path);

  -- Keep the durable row in place until the CLI accepts it. Restarting the
  -- server releases unconfirmed dispatches automatically with this connection.
  CREATE TEMP TABLE dispatching_followups (id TEXT PRIMARY KEY);
  CREATE TEMP VIEW pending_run_followups AS
    SELECT * FROM run_followup_queue WHERE id NOT IN (SELECT id FROM dispatching_followups);
`);

const localTaskCols = new Set(db.prepare('PRAGMA table_info(local_tasks)').all().map((c) => c.name));
if (!localTaskCols.has('priority')) {
  db.exec(`ALTER TABLE local_tasks ADD COLUMN priority TEXT NOT NULL DEFAULT '中'`);
}
if (!localTaskCols.has('pinned')) {
  db.exec('ALTER TABLE local_tasks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
}
if (!localTaskCols.has('updated_at')) {
  db.exec('ALTER TABLE local_tasks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
}

const repoCols = new Set(
  (db.prepare('PRAGMA table_info(repos)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!repoCols.has('worktree_deps_mode')) {
  db.exec(`ALTER TABLE repos ADD COLUMN worktree_deps_mode TEXT NOT NULL DEFAULT 'auto';`);
}
if (!repoCols.has('protected_branches')) {
  db.exec(`ALTER TABLE repos ADD COLUMN protected_branches TEXT NOT NULL DEFAULT '';`);
}
if (!repoCols.has('release_branches')) {
  db.exec(`ALTER TABLE repos ADD COLUMN release_branches TEXT NOT NULL DEFAULT '';`);
}
if (!repoCols.has('is_git')) {
  db.exec(`ALTER TABLE repos ADD COLUMN is_git INTEGER NOT NULL DEFAULT 1;`);
}

// Safe schema migration for telemetry, permission & workspace_mode columns on existing DBs
const runCols = new Set(
  (db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => c.name)
);
for (const [col, def] of [
  ['effort', "TEXT NOT NULL DEFAULT ''"],
  ['actual_model', "TEXT NOT NULL DEFAULT ''"],
  ['actual_effort', "TEXT NOT NULL DEFAULT ''"],
  ['last_usage', "TEXT NOT NULL DEFAULT '{}'"],
  ['permission_mode', "TEXT NOT NULL DEFAULT 'workspace'"],
  ['workspace_mode', "TEXT NOT NULL DEFAULT 'worktree'"],
  ['synced_user_notes', 'TEXT'],
  ['synced_user_images', 'TEXT'],
  ['synced_user_attachments', 'TEXT'],
  ['synced_yunxiao_state', 'TEXT'],
  ['cross_state', "TEXT NOT NULL DEFAULT ''"],
  ['repo_common_dir', "TEXT NOT NULL DEFAULT ''"],
  ['test_env_id', "TEXT NOT NULL DEFAULT ''"],
  ['test_env_name', "TEXT NOT NULL DEFAULT ''"],
  ['test_verdict', "TEXT NOT NULL DEFAULT ''"],
  ['test_verdict_source', "TEXT NOT NULL DEFAULT ''"],
  ['test_env_snapshot', "TEXT NOT NULL DEFAULT ''"],
  ['test_env_updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['retest_of_run_id', "TEXT NOT NULL DEFAULT ''"],
  ['workspace_root_path', "TEXT NOT NULL DEFAULT ''"],
] as const) {
  if (!runCols.has(col)) {
    db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${def};`);
  }
}

// Atomic schema migration + one-time backfill for per-run isolated supplements & 3-axis revisions (`v0.6.3`)
if (
  !runCols.has('user_images') ||
  !runCols.has('user_attachments') ||
  !runCols.has('runtime_revision') ||
  !runCols.has('context_revision') ||
  !runCols.has('verdict_revision')
) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const migratingLegacySupplements = !runCols.has('user_images');
    if (!runCols.has('user_images')) {
      db.exec(`ALTER TABLE runs ADD COLUMN user_images TEXT;`);
    }
    if (!runCols.has('user_attachments')) {
      db.exec(`ALTER TABLE runs ADD COLUMN user_attachments TEXT;`);
    }
    if (!runCols.has('runtime_revision')) {
      db.exec(`ALTER TABLE runs ADD COLUMN runtime_revision INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!runCols.has('context_revision')) {
      db.exec(`ALTER TABLE runs ADD COLUMN context_revision INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!runCols.has('verdict_revision')) {
      db.exec(`ALTER TABLE runs ADD COLUMN verdict_revision INTEGER NOT NULL DEFAULT 0;`);
    }
    // Pin historical runs' own supplements so future handoffs / synced_* updates never drop legacy attachments
    db.exec(`
      UPDATE runs
      SET
        user_images = COALESCE(user_images, synced_user_images, '[]'),
        user_attachments = COALESCE(user_attachments, synced_user_attachments, '[]')
      WHERE user_images IS NULL OR user_attachments IS NULL;
    `);
    // Pin text sync baseline ONLY during one-time legacy upgrade for runs that already established a CLI session
    if (migratingLegacySupplements) {
      db.exec(`
        UPDATE runs
        SET synced_user_notes = user_notes
        WHERE synced_user_notes IS NULL AND session_id <> '';
      `);
    }
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback();
    throw err;
  }
}

// Atomic schema migration + one-time backfill for test_executed_at so crash mid-upgrade never skips backfill
if (!runCols.has('test_executed_at')) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`ALTER TABLE runs ADD COLUMN test_executed_at INTEGER NOT NULL DEFAULT 0;`);
    db.exec(`
      UPDATE runs
      SET test_executed_at = created_at
      WHERE test_executed_at = 0
        AND mode = 'execute'
        AND (workitem_id LIKE 'tc:%' OR repo_id = '__testcase_scratch__' OR test_verdict != '' OR test_env_id != '');
    `);
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback();
    throw err;
  }
}

// R2-P1-02: Atomic schema migration + one-time conservative backfill for `session_has_rotated_secrets`
// tracked by a completion marker in `settings`, so a crash mid-migration can NEVER leave legacy runs unbackfilled.
{
  const migratedMarker = db
    .prepare(`SELECT value FROM settings WHERE key = 'migration_v0611_rotated_secrets_backfill'`)
    .get() as { value?: string } | undefined;
  const needsColumn = !runCols.has('session_has_rotated_secrets');
  const needsBackfill = needsColumn || migratedMarker?.value !== '1';
  if (needsBackfill) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (needsColumn) {
        db.exec(
          `ALTER TABLE runs ADD COLUMN session_has_rotated_secrets INTEGER NOT NULL DEFAULT 0;`
        );
      }
      db.exec(`
        UPDATE runs
        SET session_has_rotated_secrets = 1
        WHERE session_id != ''
          AND test_env_id != ''
          AND test_env_updated_at > 0;
      `);
      db.exec(`
        INSERT INTO settings (key, value)
        VALUES ('migration_v0611_rotated_secrets_backfill', '1')
        ON CONFLICT(key) DO UPDATE SET value = '1';
      `);
      db.exec('COMMIT;');
    } catch (err) {
      safeRollback();
      throw err;
    }
  }
}

const prefCols = new Set(
  (db.prepare('PRAGMA table_info(workitem_prefs)').all() as Array<{ name: string }>).map(
    (c) => c.name
  )
);
if (!prefCols.has('workspace_mode')) {
  db.exec(`ALTER TABLE workitem_prefs ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'worktree';`);
}
for (const col of [
  'review_runner',
  'review_model',
  'review_effort',
  'review_dialogue_mode',
  'review_execution_mode',
  'review_custom_prompt',
  'test_env_id',
  'linked_workspaces_json',
] as const) {
  if (!prefCols.has(col)) {
    const defVal = col === 'linked_workspaces_json' ? "'[]'" : "''";
    db.exec(`ALTER TABLE workitem_prefs ADD COLUMN ${col} TEXT NOT NULL DEFAULT ${defVal};`);
  }
}

// Ensure `run_workspaces` has `delivered_head_oid` on existing DBs (P1-07)
const runWsCols = new Set(
  (db.prepare('PRAGMA table_info(run_workspaces)').all() as Array<{ name: string }>).map((c) => c.name)
);
if (!runWsCols.has('delivered_head_oid')) {
  db.exec(`ALTER TABLE run_workspaces ADD COLUMN delivered_head_oid TEXT NOT NULL DEFAULT '';`);
}

// Re-entrant backfill: ensure historical non-scratch runs have a primary row in `run_workspaces`
{
  const missingPrimaryRuns = db
    .prepare(
      `SELECT r.id, r.repo_id, r.workspace_mode, r.worktree_path, r.branch_name, r.base_branch,
              r.repo_common_dir, r.mr_url, r.status, r.created_at,
              rp.name AS repo_name, rp.local_path AS repo_local_path, rp.is_git AS repo_is_git
       FROM runs r
       LEFT JOIN repos rp ON rp.id = r.repo_id
       WHERE r.repo_id != ''
         AND r.repo_id != '__testcase_scratch__'
         AND NOT EXISTS (SELECT 1 FROM run_workspaces rw WHERE rw.run_id = r.id)`
    )
    .all() as Array<{
      id: string;
      repo_id: string;
      workspace_mode: string;
      worktree_path: string;
      branch_name: string;
      base_branch: string;
      repo_common_dir: string;
      mr_url: string;
      status: string;
      created_at: number;
      repo_name: string | null;
      repo_local_path: string | null;
      repo_is_git: number | null;
    }>;

  if (missingPrimaryRuns.length > 0) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO run_workspaces (
          id, run_id, repo_id, repo_name, source_path, is_git, role, access,
          workspace_mode, worktree_path, branch_name, base_branch, repo_common_dir,
          mr_url, delivery_status, sort_order, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'primary', 'write', ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `);
      for (const r of missingPrimaryRuns) {
        const isGit =
          r.repo_is_git !== null && r.repo_is_git !== undefined
            ? r.repo_is_git !== 0
            : Boolean(r.branch_name || r.base_branch);
        const deliveryStatus = r.mr_url ? 'mr_created' : 'pending';
        insertStmt.run(
          `${r.id}:primary`,
          r.id,
          r.repo_id,
          r.repo_name || '',
          r.repo_local_path || r.worktree_path || '',
          isGit ? 1 : 0,
          r.workspace_mode === 'direct' ? 'direct' : 'worktree',
          r.worktree_path || '',
          r.branch_name || '',
          r.base_branch || '',
          r.repo_common_dir || '',
          r.mr_url || '',
          deliveryStatus,
          r.created_at || Date.now()
        );
      }
      db.exec('COMMIT;');
    } catch (err) {
      safeRollback();
      throw err;
    }
  }
}
if (!prefCols.has('test_env_id_set')) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(`ALTER TABLE workitem_prefs ADD COLUMN test_env_id_set INTEGER NOT NULL DEFAULT 0;`);
    db.exec(`UPDATE workitem_prefs SET test_env_id_set = 1 WHERE test_env_id != '';`);
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback();
    throw err;
  }
}

// Targeted hot-path indexes created AFTER all column migrations complete
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_runs_updated_at
    ON runs (updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_status_updated
    ON runs (status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_repo_id
    ON runs (repo_id);
  CREATE INDEX IF NOT EXISTS idx_runs_test_executed
    ON runs (workitem_id, test_executed_at DESC, created_at DESC, id DESC)
    WHERE test_executed_at > 0;
  CREATE INDEX IF NOT EXISTS idx_run_workspaces_repo_id
    ON run_workspaces (repo_id);
  CREATE INDEX IF NOT EXISTS idx_run_events_user_kind
    ON run_events (run_id, seq)
    WHERE kind = 'user';
`);

export interface AppSettings {
  active_yunxiao_profile_id: string;
  yunxiao_default_local_deleted: string;
  yunxiao_domain: string;
  yunxiao_token: string;
  yunxiao_org_id: string;
  yunxiao_project_id: string;
  yunxiao_sprint_id: string;
  yunxiao_use_mock: string;
  default_runner: 'agy' | 'codex' | 'claude' | 'pi';
  default_permission_mode: 'workspace' | 'full' | 'readonly';
  last_used_repo_id: string;
  last_used_test_env_id: string;
  last_used_runner: string;
  last_used_model: string;
  last_used_effort: string;
  last_used_permission_mode: string;
  agy_model: string;
  codex_model: string;
  claude_model: string;
  pi_provider: string;
  pi_model: string;
  openai_base_url: string;
  openai_api_key: string;
  openai_model: string;
  quick_prompt_presets: string;
  testcase_quick_prompt_presets: string;
  review_prompt_presets: string;
}

const DEFAULT_SETTINGS: AppSettings = {
  active_yunxiao_profile_id: '',
  yunxiao_default_local_deleted: 'false',
  yunxiao_domain: 'https://openapi-rdc.aliyuncs.com',
  yunxiao_token: '',
  yunxiao_org_id: '',
  yunxiao_project_id: '',
  yunxiao_sprint_id: '',
  yunxiao_use_mock: 'false',
  default_runner: 'agy',
  default_permission_mode: 'workspace',
  last_used_repo_id: '',
  last_used_test_env_id: '',
  last_used_runner: '',
  last_used_model: '',
  last_used_effort: '',
  last_used_permission_mode: 'workspace',
  agy_model: '',
  codex_model: '',
  claude_model: '',
  pi_provider: '',
  pi_model: '',
  openai_base_url: '',
  openai_api_key: '',
  openai_model: 'gpt-4o',
  quick_prompt_presets: '',
  testcase_quick_prompt_presets: '',
  review_prompt_presets: '',
};

export function getSettings(): AppSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const map: Record<string, string> = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  const merged = {
    ...DEFAULT_SETTINGS,
    ...map,
  } as AppSettings;
  if (!['agy', 'codex', 'claude', 'pi'].includes(merged.default_runner)) {
    merged.default_runner = 'agy';
  }
  if (!['workspace', 'full', 'readonly'].includes(merged.default_permission_mode)) {
    merged.default_permission_mode = 'workspace';
  }
  if (merged.last_used_runner && !['agy', 'codex', 'claude', 'pi'].includes(merged.last_used_runner)) {
    merged.last_used_runner = 'agy';
  }
  return merged;
}

export function saveSettings(partial: Partial<AppSettings>): AppSettings {
  const entries = Object.entries(partial).filter(
    ([key, val]) => val !== undefined && key in DEFAULT_SETTINGS
  );
  if (entries.length > 0) {
    const stmt = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const [key, val] of entries) {
        stmt.run(key, String(val));
      }
      db.exec('COMMIT;');
    } catch (err) {
      safeRollback();
      throw err;
    }
  }
  return getSettings();
}

export type WorktreeDepsMode = 'auto' | 'install' | 'link' | 'none';

export interface RepoRecord {
  id: string;
  name: string;
  local_path: string;
  is_git: boolean;
  base_branch: string;
  branch_prefix: string;
  check_command: string;
  codeup_repo_id: string;
  extra_rules: string;
  worktree_deps_mode?: WorktreeDepsMode;
  protected_branches?: string;
  release_branches?: string;
  created_at: number;
}

function normalizeRepoRow(row: Record<string, unknown>): RepoRecord {
  return {
    ...(row as unknown as RepoRecord),
    is_git: Number(row.is_git ?? 1) !== 0,
  };
}

export function listRepos(): RepoRecord[] {
  return (db.prepare('SELECT * FROM repos ORDER BY created_at DESC').all() as Array<
    Record<string, unknown>
  >).map(normalizeRepoRow);
}

export function getRepoById(id: string): RepoRecord | undefined {
  const row = db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? normalizeRepoRow(row) : undefined;
}

export function upsertRepo(repo: Omit<RepoRecord, 'is_git'> & { is_git?: boolean }): RepoRecord {
  const isGit = repo.is_git !== false;
  const depsMode: WorktreeDepsMode = !isGit
    ? 'none'
    : repo.worktree_deps_mode === 'install' ||
        repo.worktree_deps_mode === 'link' ||
        repo.worktree_deps_mode === 'none'
      ? repo.worktree_deps_mode
      : 'auto';
  const protectedBranches = isGit ? (repo.protected_branches || '').trim() : '';
  const releaseBranches = isGit ? (repo.release_branches || '').trim() : '';
  const nextRepo: RepoRecord = {
    ...repo,
    is_git: isGit,
    base_branch: isGit ? repo.base_branch : '',
    branch_prefix: isGit ? repo.branch_prefix : '',
    codeup_repo_id: isGit ? repo.codeup_repo_id : '',
    worktree_deps_mode: depsMode,
    protected_branches: protectedBranches,
    release_branches: releaseBranches,
  };
  db.prepare(`
    INSERT INTO repos (id, name, local_path, is_git, base_branch, branch_prefix, check_command, codeup_repo_id, extra_rules, worktree_deps_mode, protected_branches, release_branches, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      local_path = excluded.local_path,
      is_git = excluded.is_git,
      base_branch = excluded.base_branch,
      branch_prefix = excluded.branch_prefix,
      check_command = excluded.check_command,
      codeup_repo_id = excluded.codeup_repo_id,
      extra_rules = excluded.extra_rules,
      worktree_deps_mode = excluded.worktree_deps_mode,
      protected_branches = excluded.protected_branches,
      release_branches = excluded.release_branches
  `).run(
    nextRepo.id,
    nextRepo.name,
    nextRepo.local_path,
    isGit ? 1 : 0,
    nextRepo.base_branch,
    nextRepo.branch_prefix,
    nextRepo.check_command,
    nextRepo.codeup_repo_id,
    nextRepo.extra_rules,
    depsMode,
    protectedBranches,
    releaseBranches,
    nextRepo.created_at
  );
  return nextRepo;
}

export function deleteRepo(id: string): void {
  db.prepare('DELETE FROM repos WHERE id = ?').run(id);
}

export interface YunxiaoProfileRecord {
  id: string;
  name: string;
  domain: string;
  token: string;
  org_id: string;
  project_id: string;
  sprint_id: string;
  created_at: number;
  updated_at: number;
}

export function listYunxiaoProfiles(): YunxiaoProfileRecord[] {
  return db
    .prepare('SELECT * FROM yunxiao_profiles ORDER BY created_at ASC')
    .all() as unknown as YunxiaoProfileRecord[];
}

export function getYunxiaoProfileById(id: string): YunxiaoProfileRecord | undefined {
  if (!id) return undefined;
  return db
    .prepare('SELECT * FROM yunxiao_profiles WHERE id = ?')
    .get(id) as unknown as YunxiaoProfileRecord | undefined;
}

export function upsertYunxiaoProfile(
  profile: Omit<YunxiaoProfileRecord, 'updated_at'> & { updated_at?: number }
): YunxiaoProfileRecord {
  const now = profile.updated_at ?? Date.now();
  const next: YunxiaoProfileRecord = {
    ...profile,
    domain: (profile.domain || 'https://openapi-rdc.aliyuncs.com').trim() || 'https://openapi-rdc.aliyuncs.com',
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO yunxiao_profiles (
      id, name, domain, token, org_id, project_id, sprint_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      domain = excluded.domain,
      token = excluded.token,
      org_id = excluded.org_id,
      project_id = excluded.project_id,
      sprint_id = excluded.sprint_id,
      updated_at = excluded.updated_at
  `).run(
    next.id,
    next.name,
    next.domain,
    next.token,
    next.org_id,
    next.project_id,
    next.sprint_id,
    next.created_at,
    next.updated_at
  );
  return next;
}

export function updateYunxiaoProfilePartial(
  id: string,
  patch: Partial<Omit<YunxiaoProfileRecord, 'id' | 'created_at'>>
): YunxiaoProfileRecord | undefined {
  const existing = getYunxiaoProfileById(id);
  if (!existing) return undefined;
  return upsertYunxiaoProfile({
    ...existing,
    ...patch,
    updated_at: Date.now(),
  });
}

export function deleteYunxiaoProfile(id: string): void {
  db.prepare('DELETE FROM yunxiao_profiles WHERE id = ?').run(id);
}

export interface TestEnvProfileRecord {
  id: string;
  name: string;
  base_url: string;
  browser_mode: 'fresh_headed' | 'fresh_headless' | 'cdp_reuse';
  cdp_port: number;
  auth_type: 'none' | 'storage' | 'credentials';
  storage_entries: string;
  login_url: string;
  username: string;
  password: string;
  extra_notes: string;
  created_at: number;
  updated_at: number;
}

export function listTestEnvProfiles(): TestEnvProfileRecord[] {
  return db
    .prepare('SELECT * FROM test_env_profiles ORDER BY updated_at DESC, created_at ASC')
    .all() as unknown as TestEnvProfileRecord[];
}

export function getTestEnvProfileById(id: string): TestEnvProfileRecord | undefined {
  return db
    .prepare('SELECT * FROM test_env_profiles WHERE id = ?')
    .get(id) as unknown as TestEnvProfileRecord | undefined;
}

export function upsertTestEnvProfile(
  profile: Omit<TestEnvProfileRecord, 'updated_at'> & { updated_at?: number }
): TestEnvProfileRecord {
  const now = profile.updated_at ?? Date.now();
  const next: TestEnvProfileRecord = {
    ...profile,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO test_env_profiles (
      id, name, base_url, browser_mode, cdp_port, auth_type, storage_entries,
      login_url, username, password, extra_notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      base_url = excluded.base_url,
      browser_mode = excluded.browser_mode,
      cdp_port = excluded.cdp_port,
      auth_type = excluded.auth_type,
      storage_entries = excluded.storage_entries,
      login_url = excluded.login_url,
      username = excluded.username,
      password = excluded.password,
      extra_notes = excluded.extra_notes,
      updated_at = excluded.updated_at
  `).run(
    next.id,
    next.name,
    next.base_url,
    next.browser_mode,
    next.cdp_port,
    next.auth_type,
    next.storage_entries,
    next.login_url,
    next.username,
    next.password,
    next.extra_notes,
    next.created_at,
    next.updated_at
  );
  return next;
}

export function deleteTestEnvProfile(id: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM test_env_profiles WHERE id = ?').run(id);
    // Keep test_env_id_set = 1 so a task whose explicitly chosen env was deleted stays unset ('')
    // instead of silently inheriting a different older run's environment.
    db.prepare("UPDATE workitem_prefs SET test_env_id = '', test_env_id_set = 1 WHERE test_env_id = ?").run(id);
    db.prepare("UPDATE settings SET value = '' WHERE key = 'last_used_test_env_id' AND value = ?").run(id);
    db.exec('COMMIT');
  } catch (err) {
    safeRollback();
    throw err;
  }
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_review'
  | 'completed'
  | 'failed'
  | 'aborted';

export type CrossReviewScope = 'full' | 'uncommitted';

export interface CrossReviewIncrementalContext {
  userInstructions: string[];
  coderSummary: string;
}

export interface CrossUserInterjection {
  id: string;
  message: string;
  userImageFiles?: string[];
  createdAt: number;
  deliveredToReviewer?: boolean;
  deliveredToCoder?: boolean;
}

export type CrossReviewExecutionMode = 'verify' | 'static';

export interface CrossReviewCheckpoint {
  crossSessionId: string;
  reviewerRunner: 'agy' | 'codex' | 'claude' | 'pi';
  reviewerModel: string;
  reviewerEffort: string;
  autoFix: boolean;
  untilPass?: boolean;
  maxFixRounds: number;
  effectiveMaxPasses?: number;
  customPrompt: string;
  reviewScope?: CrossReviewScope;
  reviewExecutionMode?: CrossReviewExecutionMode;
  testEnvUpdatedAt?: number;
  reviewerSessionHasRotatedSecrets?: boolean;
  integrityStatus?: 'pending' | 'verified' | 'incomplete' | 'violation';
  integrityViolation?: string;
  baseHeadOid?: string;
  baseHeadOids?: Record<string, string>;
  coderBrief?: string;
  incrementalContext?: CrossReviewIncrementalContext;
  userInterjections?: CrossUserInterjection[];
  reviewerSessionId: string;
  pass: number;
  stage: 'brief' | 'reviewer' | 'coder';
  lastDiffHash?: string;
  lastDiffHashes?: Record<string, string>;
  lastReviewSummary: string;
  lastReviewerActualModel: string;
  lastCoderReply: string;
  status: 'running' | 'interrupted';
  interruptedReason?: string;
  updatedAt: number;
}

export type RunWorkspaceAccess = 'write' | 'readonly';
export type RunWorkspaceRole = 'primary' | 'linked';
export type RunWorkspaceDeliveryStatus =
  | 'pending'
  | 'local_committed'
  | 'pushed'
  | 'merged'
  | 'mr_created'
  | 'skipped';

export interface RunWorkspaceRecord {
  id: string;
  run_id: string;
  repo_id: string;
  repo_name: string;
  source_path: string;
  is_git: boolean;
  role: RunWorkspaceRole;
  access: RunWorkspaceAccess;
  workspace_mode: 'worktree' | 'direct';
  worktree_path: string;
  branch_name: string;
  base_branch: string;
  repo_common_dir: string;
  mr_url: string;
  delivery_status: RunWorkspaceDeliveryStatus;
  delivered_head_oid?: string;
  sort_order: number;
  created_at: number;
}

export type ClientRunWorkspace = Omit<RunWorkspaceRecord, 'repo_common_dir'>;

export interface RunRecord {
  id: string;
  workitem_id: string;
  workitem_serial: string;
  workitem_subject: string;
  workitem_type: string;
  repo_id: string;
  runner: 'agy' | 'codex' | 'claude' | 'pi';
  model: string;
  effort: string;
  actual_model: string;
  actual_effort: string;
  last_usage: string;
  permission_mode: 'workspace' | 'full' | 'readonly';
  workspace_mode: 'worktree' | 'direct';
  workspace_root_path?: string;
  mode: 'plan' | 'execute';
  status: RunStatus;
  branch_name: string;
  base_branch: string;
  worktree_path: string;
  session_id: string;
  user_notes: string;
  user_images?: string | null;
  user_attachments?: string | null;
  runtime_revision?: number;
  context_revision?: number;
  verdict_revision?: number;
  synced_user_notes?: string | null;
  synced_user_images?: string | null;
  synced_user_attachments?: string | null;
  synced_yunxiao_state?: string | null;
  cross_state?: string;
  repo_common_dir?: string;
  test_env_id?: string;
  test_env_name?: string;
  test_verdict?: '' | 'pass' | 'fail' | 'blocked';
  test_verdict_source?: '' | 'auto' | 'manual';
  test_executed_at?: number;
  test_env_snapshot?: string;
  test_env_updated_at?: number;
  session_has_rotated_secrets?: number;
  retest_of_run_id?: string;
  summary: string;
  error_message: string;
  mr_url: string;
  created_at: number;
  updated_at: number;
}

export interface RunBugRecord {
  id?: number;
  run_id: string;
  workitem_id: string;
  profile_id: string;
  org_id: string;
  project_id: string;
  bug_id: string;
  serial_number: string;
  subject: string;
  web_url: string;
  created_at: number;
}

function insertRunRecordStatement(run: RunRecord): RunRecord {
  db.prepare(`
    INSERT INTO runs (
      id, workitem_id, workitem_serial, workitem_subject, workitem_type,
      repo_id, runner, model, effort, actual_model, actual_effort, last_usage, permission_mode,
      workspace_mode, workspace_root_path, mode, status, branch_name, base_branch, worktree_path, session_id,
      user_notes, user_images, user_attachments, runtime_revision, context_revision, verdict_revision,
      synced_user_notes, synced_user_images, synced_user_attachments, synced_yunxiao_state, cross_state,
      repo_common_dir, test_env_id, test_env_name, test_verdict, test_verdict_source,
      test_executed_at, test_env_snapshot, test_env_updated_at, session_has_rotated_secrets, retest_of_run_id,
      summary, error_message, mr_url, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    run.id,
    run.workitem_id,
    run.workitem_serial,
    run.workitem_subject,
    run.workitem_type,
    run.repo_id,
    run.runner,
    run.model,
    run.effort,
    run.actual_model,
    run.actual_effort,
    run.last_usage,
    run.permission_mode,
    run.workspace_mode || 'worktree',
    run.workspace_root_path ?? '',
    run.mode,
    run.status,
    run.branch_name,
    run.base_branch,
    run.worktree_path,
    run.session_id,
    run.user_notes,
    run.user_images ?? '[]',
    run.user_attachments ?? '[]',
    run.runtime_revision ?? 0,
    run.context_revision ?? 0,
    run.verdict_revision ?? 0,
    run.synced_user_notes ?? null,
    run.synced_user_images ?? null,
    run.synced_user_attachments ?? null,
    run.synced_yunxiao_state ?? null,
    run.cross_state ?? '',
    run.repo_common_dir ?? '',
    run.test_env_id ?? '',
    run.test_env_name ?? '',
    run.test_verdict ?? '',
    run.test_verdict_source ?? '',
    run.test_executed_at ?? 0,
    run.test_env_snapshot ?? '',
    run.test_env_updated_at ?? 0,
    run.session_has_rotated_secrets ?? 0,
    run.retest_of_run_id ?? '',
    run.summary,
    run.error_message,
    run.mr_url,
    run.created_at,
    run.updated_at
  );
  return run;
}

export function createRunRecord(run: RunRecord): RunRecord {
  return insertRunRecordStatement(run);
}

/**
 * Atomically inserts a `runs` row together with its `run_workspaces` rows in a single SQLite transaction.
 */
export function createRunWithWorkspaces(
  run: RunRecord,
  workspaces: RunWorkspaceRecord[]
): RunRecord {
  db.exec('BEGIN IMMEDIATE;');
  try {
    insertRunRecordStatement(run);
    db.prepare('DELETE FROM run_workspaces WHERE run_id = ?').run(run.id);
    for (const ws of workspaces) {
      upsertRunWorkspace(ws);
    }
    db.exec('COMMIT;');
    return run;
  } catch (err) {
    safeRollback();
    throw err;
  }
}

function hydrateRunWorkspaceRow(row: Record<string, unknown>): RunWorkspaceRecord {
  const role = row.role === 'linked' ? 'linked' : 'primary';
  const access = row.access === 'readonly' ? 'readonly' : 'write';
  const workspace_mode = row.workspace_mode === 'direct' ? 'direct' : 'worktree';
  const rawStatus = String(row.delivery_status || 'pending');
  const delivery_status: RunWorkspaceDeliveryStatus = (
    ['pending', 'local_committed', 'pushed', 'merged', 'mr_created', 'skipped'].includes(rawStatus)
      ? rawStatus
      : 'pending'
  ) as RunWorkspaceDeliveryStatus;
  return {
    id: String(row.id || ''),
    run_id: String(row.run_id || ''),
    repo_id: String(row.repo_id || ''),
    repo_name: String(row.repo_name || ''),
    source_path: String(row.source_path || ''),
    is_git: Number(row.is_git) !== 0,
    role,
    access,
    workspace_mode,
    worktree_path: String(row.worktree_path || ''),
    branch_name: String(row.branch_name || ''),
    base_branch: String(row.base_branch || ''),
    repo_common_dir: String(row.repo_common_dir || ''),
    mr_url: String(row.mr_url || ''),
    delivery_status,
    delivered_head_oid: String(row.delivered_head_oid || ''),
    sort_order: Number(row.sort_order) || 0,
    created_at: Number(row.created_at) || 0,
  };
}

export function listRunWorkspaces(runId: string): RunWorkspaceRecord[] {
  if (!runId) return [];
  const rows = db
    .prepare(
      'SELECT * FROM run_workspaces WHERE run_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC'
    )
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map(hydrateRunWorkspaceRow);
}

export function listAllRunWorkspaces(): RunWorkspaceRecord[] {
  const rows = db
    .prepare('SELECT * FROM run_workspaces ORDER BY created_at DESC, sort_order ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map(hydrateRunWorkspaceRow);
}

/**
 * Batch-load `run_workspaces` for multiple runs in one SQLite `IN (...)` query to eliminate
 * N+1 per-run lookups on list endpoints (`/api/runs`, `/api/yunxiao/workitems`, testcases).
 */
export function listRunWorkspacesForRunIds(runIds: string[]): Map<string, RunWorkspaceRecord[]> {
  const map = new Map<string, RunWorkspaceRecord[]>();
  const unique = Array.from(new Set(runIds.filter(Boolean)));
  if (unique.length === 0) return map;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
    const slice = unique.slice(i, i + CHUNK_SIZE);
    const placeholders = slice.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT * FROM run_workspaces WHERE run_id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`
      )
      .all(...slice) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const ws = hydrateRunWorkspaceRow(row);
      const list = map.get(ws.run_id);
      if (list) list.push(ws);
      else map.set(ws.run_id, [ws]);
    }
  }
  return map;
}

export function getRunWorkspaceById(
  runId: string,
  workspaceId: string
): RunWorkspaceRecord | undefined {
  if (!runId || !workspaceId) return undefined;
  const row = db
    .prepare('SELECT * FROM run_workspaces WHERE run_id = ? AND id = ?')
    .get(runId, workspaceId) as Record<string, unknown> | undefined;
  return row ? hydrateRunWorkspaceRow(row) : undefined;
}

export function upsertRunWorkspace(ws: RunWorkspaceRecord): RunWorkspaceRecord {
  db.prepare(`
    INSERT INTO run_workspaces (
      id, run_id, repo_id, repo_name, source_path, is_git, role, access,
      workspace_mode, worktree_path, branch_name, base_branch, repo_common_dir,
      mr_url, delivery_status, delivered_head_oid, sort_order, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      repo_id = excluded.repo_id,
      repo_name = excluded.repo_name,
      source_path = excluded.source_path,
      is_git = excluded.is_git,
      role = excluded.role,
      access = excluded.access,
      workspace_mode = excluded.workspace_mode,
      worktree_path = excluded.worktree_path,
      branch_name = excluded.branch_name,
      base_branch = excluded.base_branch,
      repo_common_dir = excluded.repo_common_dir,
      mr_url = excluded.mr_url,
      delivery_status = excluded.delivery_status,
      delivered_head_oid = excluded.delivered_head_oid,
      sort_order = excluded.sort_order
  `).run(
    ws.id,
    ws.run_id,
    ws.repo_id,
    ws.repo_name,
    ws.source_path,
    ws.is_git ? 1 : 0,
    ws.role,
    ws.access,
    ws.workspace_mode,
    ws.worktree_path,
    ws.branch_name,
    ws.base_branch,
    ws.repo_common_dir,
    ws.mr_url,
    ws.delivery_status,
    ws.delivered_head_oid ?? '',
    ws.sort_order,
    ws.created_at
  );
  return ws;
}

export function replaceRunWorkspaces(runId: string, workspaces: RunWorkspaceRecord[]): void {
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare('DELETE FROM run_workspaces WHERE run_id = ?').run(runId);
    for (const ws of workspaces) {
      upsertRunWorkspace(ws);
    }
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback();
    throw err;
  }
}

export function updateRunWorkspace(
  runId: string,
  workspaceId: string,
  patch: Partial<Omit<RunWorkspaceRecord, 'id' | 'run_id'>>
): RunWorkspaceRecord | undefined {
  const existing = getRunWorkspaceById(runId, workspaceId);
  if (!existing) return undefined;
  const next: RunWorkspaceRecord = {
    ...existing,
    ...patch,
  };
  db.exec('BEGIN IMMEDIATE;');
  try {
    upsertRunWorkspace(next);
    // Keep legacy `runs` primary mirror columns synchronized whenever primary workspace mutates
    if (next.role === 'primary') {
      const mirrorFields: string[] = [];
      const mirrorVals: Array<string | number> = [];
      if (patch.worktree_path !== undefined) {
        mirrorFields.push('worktree_path = ?');
        mirrorVals.push(next.worktree_path);
      }
      if (patch.branch_name !== undefined) {
        mirrorFields.push('branch_name = ?');
        mirrorVals.push(next.branch_name);
      }
      if (patch.base_branch !== undefined) {
        mirrorFields.push('base_branch = ?');
        mirrorVals.push(next.base_branch);
      }
      if (patch.repo_common_dir !== undefined) {
        mirrorFields.push('repo_common_dir = ?');
        mirrorVals.push(next.repo_common_dir);
      }
      if (patch.mr_url !== undefined) {
        mirrorFields.push('mr_url = ?');
        mirrorVals.push(next.mr_url);
      }
      if (mirrorFields.length > 0) {
        mirrorFields.push('runtime_revision = runtime_revision + 1');
        mirrorFields.push('updated_at = ?');
        mirrorVals.push(Date.now(), runId);
        db.prepare(`UPDATE runs SET ${mirrorFields.join(', ')} WHERE id = ?`).run(...mirrorVals);
      } else {
        db.prepare('UPDATE runs SET runtime_revision = runtime_revision + 1 WHERE id = ?').run(
          runId
        );
      }
    } else {
      db.prepare('UPDATE runs SET runtime_revision = runtime_revision + 1 WHERE id = ?').run(runId);
    }
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback();
    throw err;
  }
  return next;
}

/**
 * Atomically commits recreated worktree bindings across `run_workspaces` and `runs` (resetting session/cross state).
 */
export function commitRecreatedWorkspaces(
  runId: string,
  workspacePatches: Array<{
    id: string;
    worktree_path: string;
    branch_name: string;
    base_branch: string;
    repo_common_dir: string;
    mr_url?: string;
    delivery_status?: RunWorkspaceDeliveryStatus;
  }>,
  runPatch: Partial<RunRecord>
): RunRecord | undefined {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const existing = getRunById(runId);
    if (!existing) {
      safeRollback();
      return undefined;
    }
    let primaryMirror: Partial<RunRecord> = {};
    for (const item of workspacePatches) {
      const ws = getRunWorkspaceById(runId, item.id);
      // P1-06: Strict transactional completeness — fail and rollback if ANY target workspace row is missing!
      if (!ws) {
        throw Object.assign(
          new Error(`提交工作区绑定失败：找不到会话 ${runId} 下的工作区 ${item.id}`),
          { status: 404 }
        );
      }
      const nextWs: RunWorkspaceRecord = {
        ...ws,
        worktree_path: item.worktree_path,
        branch_name: item.branch_name,
        base_branch: item.base_branch,
        repo_common_dir: item.repo_common_dir,
        mr_url: item.mr_url ?? '',
        delivery_status: item.delivery_status ?? 'pending',
        delivered_head_oid: '',
      };
      upsertRunWorkspace(nextWs);
      if (nextWs.role === 'primary') {
        primaryMirror = {
          worktree_path: nextWs.worktree_path,
          branch_name: nextWs.branch_name,
          base_branch: nextWs.base_branch,
          repo_common_dir: nextWs.repo_common_dir,
          mr_url: nextWs.mr_url,
        };
      }
    }
    // P1-01: When only linked workspaces were recreated (e.g. after a primary-direct + linked-worktree init failure),
    // sync the persisted primary workspace row back onto `runs` WITHOUT downgrading an existing strong
    // `runs.repo_common_dir` fingerprint to a weaker path-only/empty `currentPrimary.repo_common_dir`!
    if (Object.keys(primaryMirror).length === 0) {
      const currentPrimary = listRunWorkspaces(runId).find((w) => w.role === 'primary');
      if (currentPrimary) {
        const isStrongMirrorFp = (val: string | undefined | null): boolean => {
          const s = (val || '').trim();
          if (!s) return false;
          const parts = s.split('|');
          if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2] || parts[1] === 'unborn') {
            return false;
          }
          return parts[1].split(',').every((sha) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha));
        };
        const preservedPrimaryFp = isStrongMirrorFp(currentPrimary.repo_common_dir)
          ? currentPrimary.repo_common_dir
          : isStrongMirrorFp(existing.repo_common_dir)
            ? existing.repo_common_dir
            : currentPrimary.repo_common_dir || existing.repo_common_dir;
        primaryMirror = {
          worktree_path: currentPrimary.worktree_path,
          branch_name: currentPrimary.branch_name,
          base_branch: currentPrimary.base_branch,
          repo_common_dir: preservedPrimaryFp,
          mr_url: currentPrimary.mr_url,
        };
      }
    }
    const existingRuntimeRev = Number(existing.runtime_revision) || 0;
    const existingCtxRev = Number(existing.context_revision) || 0;
    const existingVerdictRev = Number(existing.verdict_revision) || 0;
    const reqRuntimeRev =
      runPatch.runtime_revision !== undefined && Number.isFinite(Number(runPatch.runtime_revision))
        ? Math.floor(Number(runPatch.runtime_revision))
        : 0;
    const reqCtxRev =
      runPatch.context_revision !== undefined && Number.isFinite(Number(runPatch.context_revision))
        ? Math.floor(Number(runPatch.context_revision))
        : 0;
    const reqVerdictRev =
      runPatch.verdict_revision !== undefined && Number.isFinite(Number(runPatch.verdict_revision))
        ? Math.floor(Number(runPatch.verdict_revision))
        : 0;
    const verdictChanged =
      (runPatch.test_verdict !== undefined && runPatch.test_verdict !== existing.test_verdict) ||
      (runPatch.test_verdict_source !== undefined &&
        runPatch.test_verdict_source !== existing.test_verdict_source);
    const minVerdictRev = existingVerdictRev + (verdictChanged ? 1 : 0);
    const nextRun: RunRecord = {
      ...existing,
      ...primaryMirror,
      ...runPatch,
      runtime_revision: Math.max(existingRuntimeRev + 1, reqRuntimeRev),
      context_revision: Math.max(existingCtxRev, reqCtxRev),
      verdict_revision: Math.max(minVerdictRev, reqVerdictRev),
      updated_at: Date.now(),
    };
    writeRunUpdateStatement(runId, nextRun);
    db.exec('COMMIT;');
    return nextRun;
  } catch (err) {
    safeRollback();
    throw err;
  }
}

/**
 * Atomically persists a positively-verified canonical `repo_common_dir` fingerprint onto the
 * matching workspace row (and mirrored `runs.repo_common_dir` ONLY for `primary` workspaces or
 * legacy single-repo runs with zero `run_workspaces` rows) BEFORE deleting the last worktree
 * registry proof.
 * Returns `false` (rolling back cleanly) whenever the expected run/workspace/path target cannot
 * be verified so callers fail closed and preserve the registry entry!
 */
export function persistVerifiedRepoCommonDirForWorktree(
  runId: string,
  expectedWorktreePath: string,
  verifiedRepoCommonDir: string,
  opts?: { workspaceId?: string }
): boolean {
  const fp = (verifiedRepoCommonDir || '').trim();
  const expectedNorm = normalizePathForCompare(expectedWorktreePath);
  const isCanonicalFp = (val: string | undefined | null): boolean => {
    const s = (val || '').trim();
    if (!s) return false;
    const parts = s.split('|');
    if (parts.length !== 3 || !parts[0] || !parts[1]) return false;
    const rootsOk =
      parts[1] === 'unborn' ||
      parts[1].split(',').every((sha) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha));
    if (!rootsOk) return false;
    return parts[2] === 'local' || /^remote:[a-f0-9]{32}$/i.test(parts[2]);
  };
  if (!runId || !isCanonicalFp(fp) || !expectedNorm) return false;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const run = getRunById(runId);
    if (!run) {
      safeRollback();
      return false;
    }
    const allWs = listRunWorkspaces(runId);
    if (allWs.length > 0 && opts?.workspaceId) {
      const ws = allWs.find((w) => w.id === opts.workspaceId);
      if (!ws) {
        safeRollback();
        return false;
      }
      const wsNorm = ws.worktree_path ? normalizePathForCompare(ws.worktree_path) : '';
      // R11-P1-04: Strictly require non-empty matching DB worktree_path (never match already-cleared path!)
      if (!wsNorm || wsNorm !== expectedNorm) {
        safeRollback();
        return false;
      }
      if (!isCanonicalFp(ws.repo_common_dir)) {
        db.prepare('UPDATE run_workspaces SET repo_common_dir = ? WHERE run_id = ? AND id = ?').run(
          fp,
          runId,
          ws.id
        );
      }
      if (ws.role === 'primary' && !isCanonicalFp(run.repo_common_dir)) {
        db.prepare(
          'UPDATE runs SET repo_common_dir = ?, runtime_revision = runtime_revision + 1 WHERE id = ?'
        ).run(fp, runId);
      }
      db.exec('COMMIT;');
      return true;
    }
    if (allWs.length > 0) {
      const matchedWs = allWs.find(
        (w) => w.worktree_path && normalizePathForCompare(w.worktree_path) === expectedNorm
      );
      if (!matchedWs) {
        safeRollback();
        return false;
      }
      if (!isCanonicalFp(matchedWs.repo_common_dir)) {
        db.prepare('UPDATE run_workspaces SET repo_common_dir = ? WHERE run_id = ? AND id = ?').run(
          fp,
          runId,
          matchedWs.id
        );
      }
      if (matchedWs.role === 'primary' && !isCanonicalFp(run.repo_common_dir)) {
        db.prepare(
          'UPDATE runs SET repo_common_dir = ?, runtime_revision = runtime_revision + 1 WHERE id = ?'
        ).run(fp, runId);
      }
      db.exec('COMMIT;');
      return true;
    }
    // Legacy single-repo run with zero `run_workspaces` rows
    const runNorm = run.worktree_path ? normalizePathForCompare(run.worktree_path) : '';
    // R11-P1-04: Strictly require non-empty matching DB worktree_path
    if (!runNorm || runNorm !== expectedNorm) {
      safeRollback();
      return false;
    }
    if (!isCanonicalFp(run.repo_common_dir)) {
      db.prepare(
        'UPDATE runs SET repo_common_dir = ?, runtime_revision = runtime_revision + 1 WHERE id = ?'
      ).run(fp, runId);
    }
    db.exec('COMMIT;');
    return true;
  } catch (err) {
    safeRollback();
    throw err;
  }
}

/**
 * Conditionally clears `worktree_path` on a workspace row (and mirrored primary `runs` column)
 * ONLY when the currently stored `worktree_path` matches `expectedPath`. Prevents stale cleanup
 * tasks from wiping a freshly recreated worktree binding.
 */
export function clearRunWorkspaceWorktreePathIfMatches(
  runId: string,
  workspaceId: string,
  expectedPath: string,
  opts?: { clearContainerPath?: string }
): boolean {
  const expectedNorm = normalizePathForCompare(expectedPath);
  if (!expectedNorm) return false;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const ws = getRunWorkspaceById(runId, workspaceId);
    if (!ws || !ws.worktree_path || normalizePathForCompare(ws.worktree_path) !== expectedNorm) {
      safeRollback();
      return false;
    }
    db.prepare("UPDATE run_workspaces SET worktree_path = '' WHERE run_id = ? AND id = ?").run(
      runId,
      workspaceId
    );
    const run = getRunById(runId);
    if (run) {
      const updates: string[] = [];
      const vals: Array<string | number> = [];
      if (ws.role === 'primary' && run.worktree_path && normalizePathForCompare(run.worktree_path) === expectedNorm) {
        updates.push("worktree_path = ''");
      }
      if (
        opts?.clearContainerPath &&
        run.workspace_root_path &&
        normalizePathForCompare(run.workspace_root_path) === normalizePathForCompare(opts.clearContainerPath)
      ) {
        updates.push("workspace_root_path = ''");
      }
      updates.push('runtime_revision = runtime_revision + 1');
      vals.push(runId);
      db.prepare(`UPDATE runs SET ${updates.join(', ')} WHERE id = ?`).run(...vals);
    }
    db.exec('COMMIT;');
    return true;
  } catch (err) {
    safeRollback();
    throw err;
  }
}

function writeRunUpdateStatement(id: string, next: RunRecord): void {
  db.prepare(`
    UPDATE runs SET
      workitem_subject = ?, mode = ?, status = ?, branch_name = ?, base_branch = ?, worktree_path = ?,
      workspace_root_path = ?,
      session_id = ?, user_notes = ?, user_images = ?, user_attachments = ?, runtime_revision = ?, context_revision = ?, verdict_revision = ?,
      synced_user_notes = ?, synced_user_images = ?, synced_user_attachments = ?,
      synced_yunxiao_state = ?, cross_state = ?, repo_common_dir = ?, test_env_id = ?, test_env_name = ?,
      test_verdict = ?, test_verdict_source = ?, test_executed_at = ?, test_env_snapshot = ?,
      test_env_updated_at = ?, session_has_rotated_secrets = ?, retest_of_run_id = ?,
      summary = ?, error_message = ?, mr_url = ?,
      runner = ?, model = ?, effort = ?, actual_model = ?, actual_effort = ?, last_usage = ?,
      permission_mode = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.workitem_subject,
    next.mode,
    next.status,
    next.branch_name,
    next.base_branch,
    next.worktree_path,
    next.workspace_root_path ?? '',
    next.session_id,
    next.user_notes,
    next.user_images ?? '[]',
    next.user_attachments ?? '[]',
    next.runtime_revision ?? 0,
    next.context_revision ?? 0,
    next.verdict_revision ?? 0,
    next.synced_user_notes ?? null,
    next.synced_user_images ?? null,
    next.synced_user_attachments ?? null,
    next.synced_yunxiao_state ?? null,
    next.cross_state ?? '',
    next.repo_common_dir ?? '',
    next.test_env_id ?? '',
    next.test_env_name ?? '',
    next.test_verdict ?? '',
    next.test_verdict_source ?? '',
    next.test_executed_at ?? 0,
    next.test_env_snapshot ?? '',
    next.test_env_updated_at ?? 0,
    next.session_has_rotated_secrets ?? 0,
    next.retest_of_run_id ?? '',
    next.summary,
    next.error_message,
    next.mr_url,
    next.runner,
    next.model,
    next.effort,
    next.actual_model,
    next.actual_effort,
    next.last_usage,
    next.permission_mode,
    next.updated_at,
    id
  );
}

export interface RunContextAtomicPatch {
  user_notes?: string;
  base_user_notes?: string;
  user_images?: string;
  add_images?: Array<{ filename: string; name: string; size: number; url: string }>;
  remove_image_filenames?: string[];
  user_attachments?: string;
  add_attachments?: Array<{
    filename: string;
    name: string;
    ext: string;
    size: number;
    charCount: number;
    warning?: string;
  }>;
  remove_attachment_filenames?: string[];
  expected_context_revision?: number;
}

export type UpdateRunContextAtomicResult =
  | { status: 'ok'; run: RunRecord }
  | { status: 'not_found' }
  | { status: 'conflict'; run: RunRecord };

function parseJsonListForContextMerge(raw: string | null | undefined): Array<Record<string, unknown>> {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ filename: item.trim() });
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const fn = (item as { filename?: unknown }).filename;
        if (typeof fn === 'string' && fn.trim()) {
          out.push(item as Record<string, unknown>);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function applyUploadDeltaMerge<T extends { filename: string }>(
  existingRaw: string | null | undefined,
  fallbackRaw: string | null | undefined,
  addItems?: T[],
  removeFilenames?: string[]
): string {
  const baseList = parseJsonListForContextMerge(
    existingRaw !== null && existingRaw !== undefined ? existingRaw : fallbackRaw
  );
  const removeSet = new Set((removeFilenames || []).map((f) => f.trim()).filter(Boolean));
  const kept: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const item of baseList) {
    const fn = String(item.filename || '').trim();
    if (!fn || removeSet.has(fn) || seen.has(fn)) continue;
    seen.add(fn);
    kept.push(item);
  }
  for (const add of addItems || []) {
    const fn = add.filename.trim();
    if (!fn || removeSet.has(fn) || seen.has(fn)) continue;
    seen.add(fn);
    kept.push(add as unknown as Record<string, unknown>);
  }
  return JSON.stringify(kept);
}

/**
 * Atomically updates a run's isolated supplement draft inside a SQLite `BEGIN IMMEDIATE` transaction.
 * Supports:
 * - Lossless multi-tab delta operations (`add_images`/`remove_image_filenames`, `add_attachments`/`remove_attachment_filenames`)
 * - Optional optimistic concurrency check on `user_notes` via `base_user_notes` (or strict `expected_context_revision`),
 *   returning `{ status: 'conflict', run: latest }` instead of silently overwriting concurrent text edits.
 */
export function updateRunContextRecordAtomic(
  id: string,
  patch: RunContextAtomicPatch
): UpdateRunContextAtomicResult {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const existing = getRunById(id);
    if (!existing) {
      safeRollback();
      return { status: 'not_found' };
    }
    if (
      patch.expected_context_revision !== undefined &&
      (Number(existing.context_revision) || 0) !== patch.expected_context_revision
    ) {
      safeRollback();
      return { status: 'conflict', run: existing };
    }
    if (
      patch.user_notes !== undefined &&
      patch.base_user_notes !== undefined &&
      (existing.user_notes || '') !== patch.base_user_notes &&
      (existing.user_notes || '') !== patch.user_notes
    ) {
      safeRollback();
      return { status: 'conflict', run: existing };
    }

    let nextUserImages = existing.user_images;
    if (patch.user_images !== undefined) {
      nextUserImages = patch.user_images;
    } else if (
      (patch.add_images && patch.add_images.length > 0) ||
      (patch.remove_image_filenames && patch.remove_image_filenames.length > 0)
    ) {
      nextUserImages = applyUploadDeltaMerge(
        existing.user_images,
        existing.synced_user_images,
        patch.add_images,
        patch.remove_image_filenames
      );
    }

    let nextUserAttachments = existing.user_attachments;
    if (patch.user_attachments !== undefined) {
      nextUserAttachments = patch.user_attachments;
    } else if (
      (patch.add_attachments && patch.add_attachments.length > 0) ||
      (patch.remove_attachment_filenames && patch.remove_attachment_filenames.length > 0)
    ) {
      nextUserAttachments = applyUploadDeltaMerge(
        existing.user_attachments,
        existing.synced_user_attachments,
        patch.add_attachments,
        patch.remove_attachment_filenames
      );
    }

    const nextRevision = (Number(existing.context_revision) || 0) + 1;
    const next: RunRecord = {
      ...existing,
      ...(patch.user_notes !== undefined ? { user_notes: patch.user_notes } : {}),
      user_images: nextUserImages,
      user_attachments: nextUserAttachments,
      context_revision: nextRevision,
      updated_at: existing.updated_at,
    };
    writeRunUpdateStatement(id, next);
    db.exec('COMMIT;');
    return { status: 'ok', run: next };
  } catch (err) {
    safeRollback();
    throw err;
  }
}

/**
 * Atomically updates a run's isolated supplement draft (`user_notes`, `user_images`, `user_attachments`)
 * while incrementing `context_revision` and preserving `updated_at` so list sorting stays stable.
 */
export function updateRunContextRecord(
  id: string,
  patch: {
    user_notes?: string;
    user_images?: string;
    user_attachments?: string;
  }
): RunRecord | undefined {
  const res = updateRunContextRecordAtomic(id, patch);
  return res.status === 'ok' ? res.run : undefined;
}

export function updateRunRecord(
  id: string,
  patch: Partial<RunRecord>,
  opts?: { preserveUpdatedAt?: boolean; bumpVerdictRevision?: boolean }
): RunRecord | undefined {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const existing = getRunById(id);
    if (!existing) {
      safeRollback();
      return undefined;
    }
    const existingRuntimeRev = Number(existing.runtime_revision) || 0;
    const existingCtxRev = Number(existing.context_revision) || 0;
    const existingVerdictRev = Number(existing.verdict_revision) || 0;
    const verdictChanged =
      Boolean(opts?.bumpVerdictRevision) ||
      (patch.test_verdict !== undefined && patch.test_verdict !== existing.test_verdict) ||
      (patch.test_verdict_source !== undefined &&
        patch.test_verdict_source !== existing.test_verdict_source);
    const minVerdictRev = existingVerdictRev + (verdictChanged ? 1 : 0);
    const reqVerdictRev =
      patch.verdict_revision !== undefined && Number.isFinite(Number(patch.verdict_revision))
        ? Math.floor(Number(patch.verdict_revision))
        : 0;
    const nextVerdictRev = Math.max(minVerdictRev, reqVerdictRev);

    const contextChanged =
      (patch.user_notes !== undefined && patch.user_notes !== existing.user_notes) ||
      (patch.user_images !== undefined && patch.user_images !== existing.user_images) ||
      (patch.user_attachments !== undefined && patch.user_attachments !== existing.user_attachments);
    const minCtxRev = existingCtxRev + (contextChanged ? 1 : 0);
    const reqCtxRev =
      patch.context_revision !== undefined && Number.isFinite(Number(patch.context_revision))
        ? Math.floor(Number(patch.context_revision))
        : 0;
    const nextCtxRev = Math.max(minCtxRev, reqCtxRev);

    const definedKeys = Object.keys(patch).filter(
      (k) => patch[k as keyof RunRecord] !== undefined
    );
    const isVerdictOnlyPatch =
      definedKeys.length > 0 &&
      definedKeys.every(
        (k) => k === 'test_verdict' || k === 'test_verdict_source' || k === 'verdict_revision'
      );
    const minRuntimeRev = existingRuntimeRev + (isVerdictOnlyPatch ? 0 : 1);
    const reqRuntimeRev =
      patch.runtime_revision !== undefined && Number.isFinite(Number(patch.runtime_revision))
        ? Math.floor(Number(patch.runtime_revision))
        : 0;
    const nextRuntimeRev = Math.max(minRuntimeRev, reqRuntimeRev);

    const next: RunRecord = {
      ...existing,
      ...patch,
      runtime_revision: nextRuntimeRev,
      context_revision: nextCtxRev,
      verdict_revision: nextVerdictRev,
      updated_at: opts?.preserveUpdatedAt ? existing.updated_at : Date.now(),
    };
    writeRunUpdateStatement(id, next);
    // Keep primary workspace row aligned atomically if caller updated mirror columns directly on `runs`
    const hasMirrorChange =
      patch.worktree_path !== undefined ||
      patch.branch_name !== undefined ||
      patch.base_branch !== undefined ||
      patch.repo_common_dir !== undefined ||
      patch.mr_url !== undefined;
    if (hasMirrorChange) {
      const primary = db
        .prepare("SELECT id FROM run_workspaces WHERE run_id = ? AND role = 'primary' LIMIT 1")
        .get(id) as { id: string } | undefined;
      if (primary?.id) {
        db.prepare(`
          UPDATE run_workspaces
          SET worktree_path = ?, branch_name = ?, base_branch = ?, repo_common_dir = ?, mr_url = ?
          WHERE id = ?
        `).run(
          next.worktree_path,
          next.branch_name,
          next.base_branch,
          next.repo_common_dir ?? '',
          next.mr_url,
          primary.id
        );
      }
    }
    db.exec('COMMIT;');
    return next;
  } catch (err) {
    safeRollback();
    throw err;
  }
}

export function getRunById(id: string): RunRecord | undefined {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as
    | RunRecord
    | undefined;
}

export function listRuns(workitemId?: string): RunRecord[] {
  if (workitemId) {
    return db
      .prepare('SELECT * FROM runs WHERE workitem_id = ? ORDER BY updated_at DESC')
      .all(workitemId) as unknown as RunRecord[];
  }
  return db
    .prepare(
      `SELECT * FROM (
        SELECT * FROM runs WHERE status IN ('running', 'queued', 'waiting_review')
        UNION
        SELECT * FROM (SELECT * FROM runs ORDER BY updated_at DESC LIMIT 100)
      ) ORDER BY updated_at DESC`
    )
    .all() as unknown as RunRecord[];
}

export function listAllRuns(): RunRecord[] {
  return db
    .prepare('SELECT * FROM runs ORDER BY updated_at DESC')
    .all() as unknown as RunRecord[];
}

export function listRunsWithWorktree(): RunRecord[] {
  return db
    .prepare(
      `SELECT * FROM runs
       WHERE worktree_path != ''
          OR EXISTS (
            SELECT 1 FROM run_workspaces rw
            WHERE rw.run_id = runs.id
              AND rw.workspace_mode != 'direct'
              AND rw.worktree_path != ''
          )
       ORDER BY updated_at DESC`
    )
    .all() as unknown as RunRecord[];
}

const SQLITE_IN_CHUNK_SIZE = 450;

function dedupeNonEmptyIds(ids: string[]): string[] {
  return Array.from(new Set(ids.map((id) => (id || '').trim()).filter(Boolean)));
}

export function getLatestRunsByWorkitem(workitemIds?: string[]): Map<string, RunRecord> {
  const map = new Map<string, RunRecord>();
  if (workitemIds) {
    const unique = dedupeNonEmptyIds(workitemIds);
    if (unique.length === 0) return map;
    for (let i = 0; i < unique.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT r.* FROM runs r
           INNER JOIN (
             SELECT workitem_id, MAX(updated_at) AS max_u
             FROM runs
             WHERE workitem_id IN (${placeholders})
             GROUP BY workitem_id
           ) latest ON r.workitem_id = latest.workitem_id AND r.updated_at = latest.max_u
           ORDER BY r.updated_at DESC, r.created_at DESC, r.id DESC`
        )
        .all(...chunk) as unknown as RunRecord[];
      for (const r of rows) {
        if (!map.has(r.workitem_id)) map.set(r.workitem_id, r);
      }
    }
    return map;
  }
  const rows = db
    .prepare(
      `SELECT r.* FROM runs r
       INNER JOIN (
         SELECT workitem_id, MAX(updated_at) AS max_u
         FROM runs
         GROUP BY workitem_id
       ) latest ON r.workitem_id = latest.workitem_id AND r.updated_at = latest.max_u
       ORDER BY r.updated_at DESC, r.created_at DESC, r.id DESC`
    )
    .all() as unknown as RunRecord[];
  for (const r of rows) {
    if (!map.has(r.workitem_id)) map.set(r.workitem_id, r);
  }
  return map;
}

export function getLatestTestRunsByWorkitem(workitemIds?: string[]): Map<string, RunRecord> {
  // Exclude in-progress retests that have not yet produced a verdict so the sidebar can display
  // "复测中 · 上次失败/通过" instead of immediately masking the previous completed verdict.
  const map = new Map<string, RunRecord>();
  if (workitemIds) {
    const unique = dedupeNonEmptyIds(workitemIds);
    if (unique.length === 0) return map;
    for (let i = 0; i < unique.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT * FROM runs
           WHERE workitem_id IN (${placeholders})
             AND test_executed_at > 0
             AND NOT (status IN ('running', 'queued') AND test_verdict = '')
           ORDER BY test_executed_at DESC, created_at DESC, id DESC`
        )
        .all(...chunk) as unknown as RunRecord[];
      for (const r of rows) {
        if (!map.has(r.workitem_id)) map.set(r.workitem_id, r);
      }
    }
    return map;
  }
  const rows = db
    .prepare(
      `SELECT * FROM runs
       WHERE test_executed_at > 0
         AND NOT (status IN ('running', 'queued') AND test_verdict = '')
       ORDER BY test_executed_at DESC, created_at DESC, id DESC`
    )
    .all() as unknown as RunRecord[];
  for (const r of rows) {
    if (!map.has(r.workitem_id)) map.set(r.workitem_id, r);
  }
  return map;
}

export function recordRunBug(bug: Omit<RunBugRecord, 'id'>): RunBugRecord {
  db.prepare(
    `INSERT OR REPLACE INTO run_bugs (
      run_id, workitem_id, profile_id, org_id, project_id, bug_id, serial_number, subject, web_url, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    bug.run_id,
    bug.workitem_id,
    bug.profile_id,
    bug.org_id,
    bug.project_id,
    bug.bug_id,
    bug.serial_number,
    bug.subject,
    bug.web_url,
    bug.created_at
  );
  return bug;
}

export function listRunBugsByRunId(runId: string): RunBugRecord[] {
  if (!runId) return [];
  return db
    .prepare('SELECT * FROM run_bugs WHERE run_id = ? ORDER BY created_at DESC')
    .all(runId) as unknown as RunBugRecord[];
}

export function listRunBugsByWorkitemId(workitemId: string): RunBugRecord[] {
  if (!workitemId) return [];
  return db
    .prepare('SELECT * FROM run_bugs WHERE workitem_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(workitemId) as unknown as RunBugRecord[];
}

export function listRunMessageEvents(runId: string): RunEventRecord[] {
  if (!runId) return [];
  return db
    .prepare("SELECT * FROM run_events WHERE run_id = ? AND kind = 'message' ORDER BY seq ASC")
    .all(runId) as unknown as RunEventRecord[];
}

export function deleteRunRecord(id: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      'DELETE FROM dispatching_followups WHERE id IN (SELECT id FROM run_followup_queue WHERE run_id = ?)'
    ).run(id);
    db.prepare('DELETE FROM run_followup_queue WHERE run_id = ?').run(id);
    db.prepare('DELETE FROM run_bugs WHERE run_id = ?').run(id);
    db.prepare('DELETE FROM run_events WHERE run_id = ?').run(id);
    db.prepare('DELETE FROM run_workspaces WHERE run_id = ?').run(id);
    db.prepare('DELETE FROM runs WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    safeRollback();
    throw err;
  }
}

export function recoverStaleRunningRuns(): number {
  const stale = db
    .prepare("SELECT id, cross_state FROM runs WHERE status = 'running'")
    .all() as Array<{ id: string; cross_state?: string }>;
  if (stale.length === 0) return 0;
  const now = Date.now();
  const stmt = db.prepare(
    'UPDATE runs SET status = ?, error_message = ?, cross_state = ?, runtime_revision = runtime_revision + 1, updated_at = ? WHERE id = ?'
  );
  const lastEventStmt = db.prepare(
    'SELECT meta FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1'
  );
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const r of stale) {
    const lastEv = lastEventStmt.get(r.id) as { meta?: string } | undefined;
    let wasCross = false;
    let unverifiedReviewerVerify = false;
    let nextCrossState = r.cross_state || '';
    if (nextCrossState) {
      try {
        const parsed = JSON.parse(nextCrossState) as CrossReviewCheckpoint;
        if (parsed && parsed.crossSessionId) {
          wasCross = true;
          parsed.status = 'interrupted';
          if (
            parsed.reviewExecutionMode === 'verify' &&
            (parsed.integrityStatus === 'pending' || parsed.stage === 'reviewer')
          ) {
            unverifiedReviewerVerify = true;
            parsed.integrityStatus = 'pending';
            parsed.integrityViolation =
              parsed.integrityViolation ||
              '服务在 Reviewer 实测验证完成工作区完整性核验前意外重启，无法确认受保护目录是否被修改；为安全起见已禁止直接断点续跑，请人工核查工作区改动后再重新发起互审。';
            parsed.interruptedReason = parsed.integrityViolation;
          } else {
            parsed.interruptedReason = '服务重启中断';
          }
          parsed.updatedAt = now;
          nextCrossState = JSON.stringify(parsed);
        }
      } catch {
        // ignore
      }
    }
    if (!wasCross && lastEv?.meta) {
      try {
        wasCross = (JSON.parse(lastEv.meta) as Record<string, unknown>).isCrossDialogue === true;
      } catch {
        wasCross = false;
      }
    }
    const nextStatus = unverifiedReviewerVerify ? 'failed' : 'aborted';
    const errText = unverifiedReviewerVerify
      ? '服务在 Reviewer 实测审查完成核验前意外重启，已禁止自动续跑，请人工核查工作区改动后再重新发起互审'
      : wasCross
        ? '服务重启导致双 AI 交叉验证中断，可点击「一键断点续跑」接着未完成阶段继续'
        : '服务重启导致本轮中断，可点击「一键重试本轮」继续';
    stmt.run(nextStatus, errText, nextCrossState, now, r.id);
    appendRunEvent({
      run_id: r.id,
      kind: 'error',
      title: unverifiedReviewerVerify
        ? '安全拦截：Reviewer 实测核验前服务重启（禁止自动续跑）'
        : wasCross
          ? '双 AI 互审中断（服务已重启）'
          : '进程中断（服务已重启）',
      content: unverifiedReviewerVerify
        ? '服务在 Reviewer 实测验证执行或核验期间意外重启，无法确认工作区与参考目录是否被修改。已保留当前工作区现场并禁止自动断点续跑，请先人工核查代码变更后再重新发起互审。'
        : wasCross
          ? '上一次服务退出时双 AI 交叉验证仍在运行，已保留断点与双方会话，可点击下方「一键断点续跑」无缝继续。'
          : '上一次服务退出时该任务仍在运行，已自动标记为中断状态，可点击下方「一键重试本轮」恢复。',
      meta: wasCross
        ? JSON.stringify({
            isCrossDialogue: true,
            isInterruptedCross: true,
            ...(unverifiedReviewerVerify ? { reviewerIntegrityViolation: true } : {}),
          })
        : '{}',
      created_at: now,
    });
  }
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback();
    throw err;
  }
  return stale.length;
}

export interface RunEventRecord {
  id?: number;
  run_id: string;
  seq: number;
  kind:
    | 'system'
    | 'user'
    | 'thinking'
    | 'message'
    | 'tool_call'
    | 'tool_result'
    | 'command'
    | 'error'
    | 'done';
  title: string;
  content: string;
  meta: string;
  created_at: number;
}

export function appendRunEvent(ev: Omit<RunEventRecord, 'id' | 'seq'>): RunEventRecord {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM run_events WHERE run_id = ?')
    .get(ev.run_id) as { maxSeq: number };
  const seq = (row?.maxSeq ?? 0) + 1;
  const info = db
    .prepare(
      'INSERT INTO run_events (run_id, seq, kind, title, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(ev.run_id, seq, ev.kind, ev.title, ev.content, ev.meta, ev.created_at);
  return {
    id: Number(info.lastInsertRowid),
    seq,
    ...ev,
  };
}

export function listRunEvents(runId: string): RunEventRecord[] {
  return db
    .prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq ASC')
    .all(runId) as unknown as RunEventRecord[];
}

export function countRunUserEvents(runId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND kind = 'user'")
    .get(runId) as { count: number };
  return row.count;
}

// Read newest-first so callers can stop as soon as their context is full. Tool output
// and thinking traces can be much larger than the conversation itself.
export function recentRunMessages(runId: string, usersOnly = false) {
  const kinds = usersOnly ? "kind = 'user'" : "kind IN ('user', 'message')";
  return db
    .prepare(`SELECT kind, title, content, meta FROM run_events WHERE run_id = ? AND ${kinds} ORDER BY seq DESC`)
    .iterate(runId) as unknown as Iterable<Pick<RunEventRecord, 'kind' | 'title' | 'content' | 'meta'>>;
}

export interface RunEventsWindowMeta {
  total: number;
  loaded: number;
  hasMore: boolean;
  omittedCount: number;
  windowStartSeq: number;
}

export interface RunEventsWindowResult {
  events: RunEventRecord[];
  meta: RunEventsWindowMeta;
}

export function listRunEventsWindow(
  runId: string,
  opts?: { limit?: number; beforeSeq?: number; all?: boolean }
): RunEventsWindowResult {
  const limit = Math.min(1000, Math.max(20, Math.floor(opts?.limit ?? 300)));
  const totalRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM run_events WHERE run_id = ?')
    .get(runId) as { cnt: number } | undefined;
  const total = Number(totalRow?.cnt || 0);

  if (total === 0) {
    return {
      events: [],
      meta: { total: 0, loaded: 0, hasMore: false, omittedCount: 0, windowStartSeq: 0 },
    };
  }

  // Incremental paging for older process events strictly before `beforeSeq`
  if (typeof opts?.beforeSeq === 'number' && Number.isFinite(opts.beforeSeq) && opts.beforeSeq >= 1) {
    const beforeSeq = Math.floor(opts.beforeSeq);
    if (beforeSeq <= 1) {
      return {
        events: [],
        meta: { total, loaded: 0, hasMore: false, omittedCount: 0, windowStartSeq: 1 },
      };
    }
    if (opts.all) {
      const batch = db
        .prepare('SELECT * FROM run_events WHERE run_id = ? AND seq < ? ORDER BY seq ASC')
        .all(runId, beforeSeq) as unknown as RunEventRecord[];
      return {
        events: batch,
        meta: {
          total,
          loaded: batch.length,
          hasMore: false,
          omittedCount: 0,
          windowStartSeq: batch[0]?.seq ?? 1,
        },
      };
    }
    const batchDesc = db
      .prepare('SELECT * FROM run_events WHERE run_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(runId, beforeSeq, limit) as unknown as RunEventRecord[];
    const batch = batchDesc.reverse();
    const nextWindowStart = batch.length > 0 ? batch[0].seq : beforeSeq;
    const remRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM run_events
         WHERE run_id = ? AND seq < ?
           AND NOT (kind IN ('user', 'message', 'done', 'error') OR (kind = 'system' AND meta LIKE '%"isCross%'))`
      )
      .get(runId, nextWindowStart) as { cnt: number } | undefined;
    const omittedCount = Number(remRow?.cnt || 0);
    return {
      events: batch,
      meta: {
        total,
        loaded: batch.length,
        hasMore: omittedCount > 0,
        omittedCount,
        windowStartSeq: nextWindowStart,
      },
    };
  }

  // Initial load: if full requested or small enough, return everything directly
  if (opts?.all || total <= limit) {
    const all = listRunEvents(runId);
    return {
      events: all,
      meta: {
        total,
        loaded: all.length,
        hasMore: false,
        omittedCount: 0,
        windowStartSeq: all[0]?.seq ?? 0,
      },
    };
  }

  // Large run: return the latest `limit` events PLUS all earlier key conversation / cross-review events
  const tailDesc = db
    .prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?')
    .all(runId, limit) as unknown as RunEventRecord[];
  const tail = tailDesc.reverse();
  const windowStartSeq = tail[0]?.seq ?? 1;

  const earlierKey = db
    .prepare(
      `SELECT * FROM run_events
       WHERE run_id = ? AND seq < ?
         AND (kind IN ('user', 'message', 'done', 'error') OR (kind = 'system' AND meta LIKE '%"isCross%'))
       ORDER BY seq ASC`
    )
    .all(runId, windowStartSeq) as unknown as RunEventRecord[];

  const merged = [...earlierKey, ...tail];
  const omittedCount = Math.max(0, total - merged.length);
  return {
    events: merged,
    meta: {
      total,
      loaded: merged.length,
      hasMore: omittedCount > 0,
      omittedCount,
      windowStartSeq,
    },
  };
}

export function listRunEventsAfter(
  runId: string,
  afterSeq: number,
  rawLimit = 500
): { events: RunEventRecord[]; hasMore: boolean; total: number } {
  const totalRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM run_events WHERE run_id = ?')
    .get(runId) as { cnt: number } | undefined;
  const total = Number(totalRow?.cnt || 0);
  const limit = Math.max(1, Math.min(2000, Math.floor(rawLimit || 500)));
  const rows = db
    .prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
    .all(runId, Math.max(0, Math.floor(afterSeq)), limit + 1) as unknown as RunEventRecord[];
  const hasMore = rows.length > limit;
  const events = hasMore ? rows.slice(0, limit) : rows;
  return { events, hasMore, total };
}

export interface PersistedQueuedFollowupItem {
  id: string;
  message: string;
  mode?: 'plan' | 'execute';
  runner?: 'agy' | 'codex' | 'claude' | 'pi';
  model?: string;
  effort?: string;
  permissionMode?: 'workspace' | 'full' | 'readonly';
  userImageFiles?: string[];
  userAttachmentFiles?: string[];
  createdAt: number;
}

function parseQueuedRow(row: { payload: string }): PersistedQueuedFollowupItem | null {
  try {
    const parsed = JSON.parse(row.payload) as PersistedQueuedFollowupItem;
    if (parsed && typeof parsed.id === 'string' && typeof parsed.message === 'string') {
      return parsed;
    }
  } catch {
    // ignore malformed row
  }
  return null;
}

export function listRunFollowupQueue(runId: string): PersistedQueuedFollowupItem[] {
  const rows = db
    .prepare(
      'SELECT payload FROM pending_run_followups WHERE run_id = ? ORDER BY sort_order ASC, created_at ASC'
    )
    .all(runId) as Array<{ payload: string }>;
  const out: PersistedQueuedFollowupItem[] = [];
  for (const r of rows) {
    const item = parseQueuedRow(r);
    if (item) out.push(item);
  }
  return out;
}

export function hasStoredRunFollowups(runId: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM run_followup_queue WHERE run_id = ? LIMIT 1').get(runId));
}

export function reserveRunFollowupItem(runId: string, itemId: string): boolean {
  const result = db.prepare(
    'INSERT INTO dispatching_followups (id) SELECT id FROM pending_run_followups WHERE run_id = ? AND id = ?'
  ).run(runId, itemId);
  return result.changes === 1;
}

export function finishRunFollowupDispatch(
  runId: string,
  itemId: string,
  outcome: 'delivered' | 'retry'
): void {
  if (outcome === 'delivered') {
    db.prepare('DELETE FROM run_followup_queue WHERE run_id = ? AND id = ?').run(runId, itemId);
  }
  db.prepare('DELETE FROM dispatching_followups WHERE id = ?').run(itemId);
}

export function listAllRunFollowupQueueItems(): PersistedQueuedFollowupItem[] {
  const rows = db
    .prepare('SELECT payload FROM run_followup_queue ORDER BY created_at ASC')
    .all() as Array<{ payload: string }>;
  const out: PersistedQueuedFollowupItem[] = [];
  for (const r of rows) {
    const item = parseQueuedRow(r);
    if (item) out.push(item);
  }
  return out;
}

export function enqueueRunFollowupItem(
  runId: string,
  item: PersistedQueuedFollowupItem
): PersistedQueuedFollowupItem[] {
  const row = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS maxOrd FROM run_followup_queue WHERE run_id = ?')
    .get(runId) as { maxOrd: number } | undefined;
  const nextOrd = (row?.maxOrd ?? 0) + 1;
  db.prepare(
    'INSERT OR REPLACE INTO run_followup_queue (id, run_id, payload, sort_order, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(item.id, runId, JSON.stringify(item), nextOrd, item.createdAt || Date.now());
  return listRunFollowupQueue(runId);
}

export function prependRunFollowupItem(
  runId: string,
  item: PersistedQueuedFollowupItem
): PersistedQueuedFollowupItem[] {
  const row = db
    .prepare('SELECT COALESCE(MIN(sort_order), 1) AS minOrd FROM run_followup_queue WHERE run_id = ?')
    .get(runId) as { minOrd: number } | undefined;
  const prevOrd = (row?.minOrd ?? 1) - 1;
  db.prepare(
    'INSERT OR REPLACE INTO run_followup_queue (id, run_id, payload, sort_order, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(item.id, runId, JSON.stringify(item), prevOrd, item.createdAt || Date.now());
  return listRunFollowupQueue(runId);
}

export function popNextRunFollowupItem(runId: string): PersistedQueuedFollowupItem | null {
  const row = db
    .prepare(
      'SELECT id, payload FROM pending_run_followups WHERE run_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1'
    )
    .get(runId) as { id: string; payload: string } | undefined;
  if (!row) return null;
  db.prepare('DELETE FROM run_followup_queue WHERE id = ?').run(row.id);
  return parseQueuedRow(row);
}

export function removeRunFollowupItem(
  runId: string,
  itemId: string
): { removed: PersistedQueuedFollowupItem | null; queue: PersistedQueuedFollowupItem[] } {
  const row = db
    .prepare('SELECT id, payload FROM pending_run_followups WHERE run_id = ? AND id = ?')
    .get(runId, itemId) as { id: string; payload: string } | undefined;
  if (!row) {
    return { removed: null, queue: listRunFollowupQueue(runId) };
  }
  db.prepare('DELETE FROM run_followup_queue WHERE id = ?').run(row.id);
  return { removed: parseQueuedRow(row), queue: listRunFollowupQueue(runId) };
}

export function clearRunFollowupQueue(runId: string): PersistedQueuedFollowupItem[] {
  const existing = listRunFollowupQueue(runId);
  db.prepare(
    'DELETE FROM run_followup_queue WHERE id IN (SELECT id FROM pending_run_followups WHERE run_id = ?)'
  ).run(runId);
  return existing;
}

export function listUserEventMetaStrings(): string[] {
  const rows = db
    .prepare("SELECT meta FROM run_events WHERE kind = 'user' AND meta LIKE '%userImageFiles%'")
    .all() as Array<{ meta: string }>;
  return rows.map((r) => r.meta);
}

export function getDbStats(): {
  dbPath: string;
  runCount: number;
  eventCount: number;
  queueCount: number;
} {
  const r = db.prepare('SELECT COUNT(*) AS c FROM runs').get() as { c: number };
  const e = db.prepare('SELECT COUNT(*) AS c FROM run_events').get() as { c: number };
  const q = db.prepare('SELECT COUNT(*) AS c FROM run_followup_queue').get() as { c: number };
  return {
    dbPath,
    runCount: Number(r?.c || 0),
    eventCount: Number(e?.c || 0),
    queueCount: Number(q?.c || 0),
  };
}

export function vacuumDatabase(): void {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('VACUUM;');
}

export const LOCAL_TASK_STATUSES = [
  { id: 'local:todo', name: '待处理' },
  { id: 'local:in_progress', name: '处理中' },
  { id: 'local:waiting_review', name: '待验收' },
  { id: 'local:done', name: '已完成' },
  { id: 'local:closed', name: '已关闭' },
] as const;

export function localTaskStatusById(id: unknown) {
  const status = LOCAL_TASK_STATUSES.find((s) => s.id === id);
  if (!status) throw Object.assign(new Error('无效的本地任务状态 ID'), { status: 400 });
  return status;
}

export interface LocalTaskRecord {
  id: string;
  serial_number: string;
  subject: string;
  description: string;
  category: string;
  status_name: string;
  priority: string;
  pinned: number;
  created_at: number;
  updated_at: number;
}

export type LocalTaskPatch = Partial<Pick<LocalTaskRecord,
  'subject' | 'description' | 'category' | 'priority' | 'status_name' | 'pinned'
>>;

function validateLocalTaskFields(fields: LocalTaskPatch): void {
  const invalid = (message: string): never => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  if ('subject' in fields && (typeof fields.subject !== 'string' || !fields.subject.trim() || fields.subject.length > 200)) {
    invalid('任务标题不能为空且不能超过 200 字');
  }
  if ('description' in fields && (typeof fields.description !== 'string' || fields.description.length > 50000)) {
    invalid('任务描述应为不超过 50000 字的文本');
  }
  if ('category' in fields && !['Task', 'Bug', 'Req'].includes(fields.category ?? '')) {
    invalid('任务类型仅支持 Task、Bug 或 Req');
  }
  if ('priority' in fields && !['高', '中', '低'].includes(fields.priority ?? '')) {
    invalid('优先级仅支持高、中或低');
  }
  if ('status_name' in fields && !LOCAL_TASK_STATUSES.some((s) => s.name === fields.status_name)) {
    invalid('无效的本地任务状态');
  }
  if ('pinned' in fields && fields.pinned !== 0 && fields.pinned !== 1) {
    invalid('置顶标记无效');
  }
}

export type LocalTaskSummaryRecord = Omit<LocalTaskRecord, 'description'>;

export function listLocalTasks(): LocalTaskRecord[] {
  return db
    .prepare(`SELECT * FROM local_tasks ORDER BY pinned DESC,
      CASE WHEN updated_at > 0 THEN updated_at ELSE created_at END DESC, created_at DESC`)
    .all() as unknown as LocalTaskRecord[];
}

export function listLocalTaskSummaries(): LocalTaskSummaryRecord[] {
  return db
    .prepare(
      `SELECT id, serial_number, subject, category, status_name, priority, pinned, created_at, updated_at
       FROM local_tasks
       ORDER BY pinned DESC,
         CASE WHEN updated_at > 0 THEN updated_at ELSE created_at END DESC, created_at DESC`
    )
    .all() as unknown as LocalTaskSummaryRecord[];
}

export function createLocalTask(
  input: Omit<LocalTaskRecord, 'priority' | 'pinned' | 'updated_at'> & { priority?: string }
): LocalTaskRecord {
  const task = { priority: '中', ...input, pinned: 0, updated_at: input.created_at };
  validateLocalTaskFields(task);
  task.subject = task.subject.trim();
  db.prepare(`INSERT INTO local_tasks
    (id, serial_number, subject, description, category, status_name, priority, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(task.id, task.serial_number, task.subject, task.description, task.category,
    task.status_name, task.priority, task.created_at, task.updated_at);
  return task;
}

export function updateLocalTask(
  id: string,
  patch: LocalTaskPatch,
  opts?: { expectedUpdatedAt?: number }
): LocalTaskRecord {
  validateLocalTaskFields(patch);
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = getLocalTaskById(id);
    if (!current) throw Object.assign(new Error('本地任务不存在或已被删除'), { status: 404 });
    const currentUpdatedAt = current.updated_at || current.created_at;
    if (
      opts?.expectedUpdatedAt !== undefined &&
      currentUpdatedAt !== opts.expectedUpdatedAt
    ) {
      throw Object.assign(
        new Error('该本地任务已在其他窗口或设备更新，请先加载最新内容后再保存，避免覆盖他人或另一端的修改'),
        { status: 409, code: 'LOCAL_TASK_CONFLICT' }
      );
    }
    const next = { ...current, ...patch, updated_at: Math.max(Date.now(), currentUpdatedAt + 1) };
    if (patch.subject !== undefined) next.subject = patch.subject.trim();
    db.prepare(`UPDATE local_tasks SET subject = ?, description = ?, category = ?, priority = ?,
      status_name = ?, pinned = ?, updated_at = ? WHERE id = ?`)
      .run(next.subject, next.description, next.category, next.priority,
        next.status_name, next.pinned, next.updated_at, id);
    if (next.subject !== current.subject) {
      db.prepare('UPDATE runs SET workitem_subject = ? WHERE workitem_id = ?').run(next.subject, id);
    }
    if (next.category !== current.category) {
      const nextWorkitemType =
        next.category === 'Bug' ? '缺陷' : next.category === 'Req' ? '需求' : '任务';
      db.prepare('UPDATE runs SET workitem_type = ? WHERE workitem_id = ?').run(nextWorkitemType, id);
    }
    db.exec('COMMIT');
    return next;
  } catch (err) {
    safeRollback();
    throw err;
  }
}

export function getLocalTaskById(id: string): LocalTaskRecord | undefined {
  return db
    .prepare('SELECT * FROM local_tasks WHERE id = ?')
    .get(id) as unknown as LocalTaskRecord | undefined;
}

export function countRunsByRepoId(repoId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT id AS run_id FROM runs WHERE repo_id = ?
         UNION
         SELECT run_id FROM run_workspaces WHERE repo_id = ?
       )`
    )
    .get(repoId, repoId) as { cnt: number } | undefined;
  return Number(row?.cnt || 0);
}

export function deleteLocalTask(id: string): 'deleted' | 'not_found' | 'has_runs' {
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT id FROM local_tasks WHERE id = ?').get(id) as
      | { id: string }
      | undefined;
    if (!existing) {
      safeRollback();
      return 'not_found';
    }
    const runCountRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM runs WHERE workitem_id = ?')
      .get(id) as { cnt: number } | undefined;
    if (Number(runCountRow?.cnt || 0) > 0) {
      safeRollback();
      return 'has_runs';
    }
    db.prepare('DELETE FROM workitem_prefs WHERE workitem_id = ?').run(id);
    db.prepare('DELETE FROM local_tasks WHERE id = ?').run(id);
    db.exec('COMMIT');
    return 'deleted';
  } catch (err) {
    safeRollback();
    throw err;
  }
}

function normalizeUploadNameForCompare(name: string): string {
  const base = path.basename(name.trim());
  return process.platform === 'win32' ? base.toLowerCase() : base;
}

export function isUploadFilenameReferenced(filename: string): boolean {
  const base = path.basename(filename.trim());
  if (!base) return false;
  const targetNorm = normalizeUploadNameForCompare(base);
  const pattern = `%${base}%`;

  const prefRows = db
    .prepare('SELECT user_images, user_attachments FROM workitem_prefs WHERE user_images LIKE ? OR user_attachments LIKE ?')
    .all(pattern, pattern) as Array<{ user_images: string; user_attachments: string }>;
  for (const r of prefRows) {
    for (const raw of [r.user_images, r.user_attachments]) {
      for (const fn of extractFilenamesFromUploadJson(raw)) {
        if (normalizeUploadNameForCompare(fn) === targetNorm) return true;
      }
    }
  }

  const runRows = db
    .prepare(
      'SELECT user_images, user_attachments, synced_user_images, synced_user_attachments FROM runs WHERE user_images LIKE ? OR user_attachments LIKE ? OR synced_user_images LIKE ? OR synced_user_attachments LIKE ?'
    )
    .all(pattern, pattern, pattern, pattern) as Array<{
    user_images: string | null;
    user_attachments: string | null;
    synced_user_images: string | null;
    synced_user_attachments: string | null;
  }>;
  for (const r of runRows) {
    for (const raw of [
      r.user_images,
      r.user_attachments,
      r.synced_user_images,
      r.synced_user_attachments,
    ]) {
      for (const fn of extractFilenamesFromUploadJson(raw)) {
        if (normalizeUploadNameForCompare(fn) === targetNorm) return true;
      }
    }
  }

  const qRows = db
    .prepare('SELECT payload FROM run_followup_queue WHERE payload LIKE ?')
    .all(pattern) as Array<{ payload: string }>;
  for (const r of qRows) {
    try {
      const parsed = JSON.parse(r.payload) as {
        userImageFiles?: unknown;
        userAttachmentFiles?: unknown;
      };
      for (const list of [parsed?.userImageFiles, parsed?.userAttachmentFiles]) {
        if (Array.isArray(list)) {
          for (const fn of list) {
            if (typeof fn === 'string' && normalizeUploadNameForCompare(fn) === targetNorm) return true;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const evRows = db
    .prepare("SELECT meta FROM run_events WHERE kind = 'user' AND meta LIKE ?")
    .all(pattern) as Array<{ meta: string }>;
  for (const r of evRows) {
    try {
      const parsed = JSON.parse(r.meta) as { userImageFiles?: unknown };
      if (Array.isArray(parsed?.userImageFiles)) {
        for (const fn of parsed.userImageFiles) {
          if (typeof fn === 'string' && normalizeUploadNameForCompare(fn) === targetNorm) return true;
        }
      }
    } catch {
      // ignore
    }
  }

  return false;
}

export interface WorkitemPrefsRecord {
  workitem_id: string;
  repo_id: string;
  base_branch: string;
  workspace_mode: string;
  linked_workspaces_json?: string;
  test_env_id: string;
  test_env_id_set?: number;
  runner: string;
  model: string;
  effort: string;
  permission_mode: string;
  review_runner: string;
  review_model: string;
  review_effort: string;
  review_dialogue_mode: string;
  review_execution_mode: string;
  review_custom_prompt: string;
  user_notes: string;
  user_images: string;
  user_attachments: string;
  updated_at: number;
}

export function getWorkitemPrefs(workitemId: string): WorkitemPrefsRecord | undefined {
  return db
    .prepare('SELECT * FROM workitem_prefs WHERE workitem_id = ?')
    .get(workitemId) as unknown as WorkitemPrefsRecord | undefined;
}

export function listAllWorkitemPrefs(): WorkitemPrefsRecord[] {
  return db.prepare('SELECT * FROM workitem_prefs').all() as unknown as WorkitemPrefsRecord[];
}

export interface WorkitemPrefsListSummary {
  workitem_id: string;
  repo_id: string;
  user_notes: string;
  user_images: string;
  user_attachments: string;
}

export function listWorkitemSummaryPrefsForIds(
  workitemIds: string[]
): Map<string, WorkitemPrefsListSummary> {
  const map = new Map<string, WorkitemPrefsListSummary>();
  const unique = dedupeNonEmptyIds(workitemIds);
  if (unique.length === 0) return map;
  for (let i = 0; i < unique.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT workitem_id, repo_id, user_notes, user_images, user_attachments
         FROM workitem_prefs
         WHERE workitem_id IN (${placeholders})`
      )
      .all(...chunk) as unknown as WorkitemPrefsListSummary[];
    for (const row of rows) {
      map.set(row.workitem_id, row);
    }
  }
  return map;
}

export function upsertWorkitemPrefs(
  workitemId: string,
  patch: Partial<Omit<WorkitemPrefsRecord, 'workitem_id' | 'updated_at'>>
): WorkitemPrefsRecord {
  const existing = getWorkitemPrefs(workitemId);
  const next: WorkitemPrefsRecord = {
    workitem_id: workitemId,
    repo_id: patch.repo_id ?? existing?.repo_id ?? '',
    base_branch: patch.base_branch ?? existing?.base_branch ?? '',
    workspace_mode: patch.workspace_mode ?? existing?.workspace_mode ?? 'worktree',
    linked_workspaces_json:
      patch.linked_workspaces_json ?? existing?.linked_workspaces_json ?? '[]',
    test_env_id: patch.test_env_id ?? existing?.test_env_id ?? '',
    test_env_id_set:
      patch.test_env_id !== undefined
        ? 1
        : (patch.test_env_id_set ?? existing?.test_env_id_set ?? (existing?.test_env_id ? 1 : 0)),
    runner: patch.runner ?? existing?.runner ?? '',
    model: patch.model ?? existing?.model ?? '',
    effort: patch.effort ?? existing?.effort ?? '',
    permission_mode: patch.permission_mode ?? existing?.permission_mode ?? '',
    review_runner: patch.review_runner ?? existing?.review_runner ?? '',
    review_model: patch.review_model ?? existing?.review_model ?? '',
    review_effort: patch.review_effort ?? existing?.review_effort ?? '',
    review_dialogue_mode: patch.review_dialogue_mode ?? existing?.review_dialogue_mode ?? '',
    review_execution_mode:
      patch.review_execution_mode ?? existing?.review_execution_mode ?? '',
    review_custom_prompt: patch.review_custom_prompt ?? existing?.review_custom_prompt ?? '',
    user_notes: patch.user_notes ?? existing?.user_notes ?? '',
    user_images: patch.user_images ?? existing?.user_images ?? '[]',
    user_attachments: patch.user_attachments ?? existing?.user_attachments ?? '[]',
    updated_at: Date.now(),
  };

  db.prepare(`
    INSERT INTO workitem_prefs (
      workitem_id, repo_id, base_branch, workspace_mode, linked_workspaces_json, test_env_id, test_env_id_set, runner, model, effort, permission_mode,
      review_runner, review_model, review_effort, review_dialogue_mode, review_execution_mode, review_custom_prompt,
      user_notes, user_images, user_attachments, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workitem_id) DO UPDATE SET
      repo_id = excluded.repo_id,
      base_branch = excluded.base_branch,
      workspace_mode = excluded.workspace_mode,
      linked_workspaces_json = excluded.linked_workspaces_json,
      test_env_id = excluded.test_env_id,
      test_env_id_set = excluded.test_env_id_set,
      runner = excluded.runner,
      model = excluded.model,
      effort = excluded.effort,
      permission_mode = excluded.permission_mode,
      review_runner = excluded.review_runner,
      review_model = excluded.review_model,
      review_effort = excluded.review_effort,
      review_dialogue_mode = excluded.review_dialogue_mode,
      review_execution_mode = excluded.review_execution_mode,
      review_custom_prompt = excluded.review_custom_prompt,
      user_notes = excluded.user_notes,
      user_images = excluded.user_images,
      user_attachments = excluded.user_attachments,
      updated_at = excluded.updated_at
  `).run(
    next.workitem_id,
    next.repo_id,
    next.base_branch,
    next.workspace_mode,
    next.linked_workspaces_json ?? '[]',
    next.test_env_id,
    next.test_env_id_set ?? 0,
    next.runner,
    next.model,
    next.effort,
    next.permission_mode,
    next.review_runner,
    next.review_model,
    next.review_effort,
    next.review_dialogue_mode,
    next.review_execution_mode,
    next.review_custom_prompt,
    next.user_notes,
    next.user_images,
    next.user_attachments,
    next.updated_at
  );

  return next;
}
