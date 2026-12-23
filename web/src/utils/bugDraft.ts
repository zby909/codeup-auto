import type { RunRecord, SafeTestEnvProfile, WorkitemDetail } from '../types';

export interface BugDraftResult {
  subject: string;
  description: string;
}

/**
 * Normalize Chinese & English priority names cleanly so "高"/"中"/"紧急" never fall through to "低".
 * Unrecognized priorities keep the project's configured default value.
 */
export function matchPriorityOptionRegex(sourcePriority?: string): RegExp | null {
  const p = (sourcePriority || '').trim();
  if (!p || p === '-') return null;
  if (/^(?:P0|紧急|最高|urgent|critical)$/i.test(p)) return /紧急|P0|最高/i;
  if (/^(?:P1|高|high)$/i.test(p)) return /高|P1/i;
  if (/^(?:P2|中|普通|一般|medium|normal)$/i.test(p)) return /中|P2/i;
  if (/^(?:P3|P4|低|low)$/i.test(p)) return /低|P3/i;
  return null;
}

const SENSITIVE_QUERY_KEY_RE =
  /^(?:access_?token|id_?token|refresh_?token|auth(?:orization)?|token|api_?key|secret|sig(?:nature)?|ticket|code|session(?:_?id)?|pwd|password)$/i;

export function sanitizeUrlForBugDraft(rawUrl: string | undefined | null): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.username = '';
    u.password = '';
    for (const k of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEY_RE.test(k)) {
        u.searchParams.delete(k);
      }
    }
    if (u.hash) {
      const body = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
      const eqIdx = body.indexOf('=');
      const qIdxInBody = body.indexOf('?');
      const isKvOAuthFragment =
        Boolean(body) &&
        !body.startsWith('/') &&
        eqIdx > 0 &&
        (qIdxInBody === -1 || eqIdx < qIdxInBody);
      if (isKvOAuthFragment) {
        const fragQs = new URLSearchParams(body);
        let mutated = false;
        const rebuilt: Array<[string, string]> = [];
        for (const [k, v] of fragQs.entries()) {
          if (SENSITIVE_QUERY_KEY_RE.test(k)) {
            mutated = true;
            continue;
          }
          const vq = v.indexOf('?');
          if (vq >= 0) {
            const subQs = new URLSearchParams(v.slice(vq + 1));
            let subMut = false;
            for (const sk of Array.from(subQs.keys())) {
              if (SENSITIVE_QUERY_KEY_RE.test(sk)) {
                subQs.delete(sk);
                subMut = true;
              }
            }
            if (subMut) {
              mutated = true;
              const nextSub = subQs.toString();
              const prefix = v.slice(0, vq);
              rebuilt.push([k, nextSub ? `${prefix}?${nextSub}` : prefix]);
              continue;
            }
          }
          rebuilt.push([k, v]);
        }
        if (mutated) {
          const nextFrag = new URLSearchParams(rebuilt).toString();
          u.hash = nextFrag ? `#${nextFrag}` : '';
        }
      } else if (body.includes('?')) {
        const qIdx = u.hash.indexOf('?');
        const hashPath = u.hash.slice(0, qIdx);
        const hashQs = new URLSearchParams(u.hash.slice(qIdx + 1));
        for (const k of Array.from(hashQs.keys())) {
          if (SENSITIVE_QUERY_KEY_RE.test(k)) {
            hashQs.delete(k);
          }
        }
        const nextHashQs = hashQs.toString();
        u.hash = nextHashQs ? `${hashPath}?${nextHashQs}` : hashPath;
      }
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}

function redactObviousTokens(raw: string): string {
  if (!raw) return '';
  // Redact accidental JWT tokens (3 dot-separated base64url segments starting with eyJ)
  return raw.replace(
    /\b(?:Bearer\s+)?eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[TOKEN_REDACTED]'
  );
}

export function stripVerdictTag(raw: string): string {
  return (raw || '')
    .replace(/(?:^|\r?\n)[ \t]*\[{1,2}\s*VERDICT\s*[:：]\s*(?:PASS|FAIL|BLOCKED)\s*\]{1,2}[ \t]*(?=\r?\n|$)/gi, '')
    .trim();
}

function parseEnvSnapshot(rawSnapshot?: string): { name?: string; base_url?: string } | null {
  if (!rawSnapshot || !rawSnapshot.trim()) return null;
  try {
    const parsed = JSON.parse(rawSnapshot) as { name?: string; base_url?: string };
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // ignore malformed snapshot
  }
  return null;
}

export function buildBugDraft(params: {
  workitem?: WorkitemDetail | null;
  run?: RunRecord | null;
  testEnv?: SafeTestEnvProfile | null;
  reportMarkdown?: string;
}): BugDraftResult {
  const { workitem, run, testEnv, reportMarkdown } = params;
  const serial = workitem?.serialNumber || run?.workitem_serial || '';
  const baseTitle = (workitem?.subject || run?.workitem_subject || '实测发现缺陷').trim();
  const prefixedTitle = baseTitle.startsWith('【')
    ? baseTitle
    : `【缺陷】${baseTitle}`;
  const subject = serial && !prefixedTitle.includes(serial)
    ? `${prefixedTitle}（${serial}）`
    : prefixedTitle;

  const metaLines: string[] = [];
  if (serial || baseTitle) {
    const label = workitem?.isTestcase ? '来源测试用例' : '来源工作项';
    const refText = workitem?.webUrl
      ? `[${serial || baseTitle}](${workitem.webUrl}) ${baseTitle}`
      : `${serial ? `[${serial}] ` : ''}${baseTitle}`;
    metaLines.push(`- **${label}**：${refText}`);
  }

  // Prefer the immutable test_env_snapshot captured when the run executed; never silently fall back
  // to an unrelated currently-selected env when a historical run had no env configured.
  const snap = parseEnvSnapshot(run?.test_env_snapshot);
  if (snap?.name) {
    const safeUrl = sanitizeUrlForBugDraft(snap.base_url);
    metaLines.push(`- **测试环境**：${snap.name}${safeUrl ? ` (${safeUrl})` : ''}`);
  } else if (run?.test_env_name) {
    const matchingEnv = run.test_env_id && testEnv?.id === run.test_env_id ? testEnv : null;
    const safeUrl = matchingEnv ? sanitizeUrlForBugDraft(matchingEnv.base_url) : '';
    metaLines.push(`- **测试环境**：${run.test_env_name}${safeUrl ? ` (${safeUrl})` : ''}`);
  } else if (!run && testEnv) {
    const safeUrl = sanitizeUrlForBugDraft(testEnv.base_url);
    metaLines.push(`- **测试环境**：${testEnv.name}${safeUrl ? ` (${safeUrl})` : ''}`);
  }

  if (workitem?.isTestcase && workitem.directoryName) {
    metaLines.push(
      `- **所属模块**：${workitem.testRepoName ? `${workitem.testRepoName} / ` : ''}${workitem.directoryName}`
    );
  }

  const sections: string[] = [];
  if (metaLines.length > 0) {
    sections.push(`### 基本信息\n${metaLines.join('\n')}`);
  }

  const cleanReport = redactObviousTokens(stripVerdictTag(reportMarkdown || run?.summary || ''));
  if (cleanReport) {
    sections.push(`### 实测现象与复现详情\n${cleanReport}`);
  } else if (workitem?.isTestcase && workitem.testcaseSteps && workitem.testcaseSteps.length > 0) {
    const stepsMd = workitem.testcaseSteps
      .map((s, idx) => `${idx + 1}. ${s.step.trim() || '（待补充）'}`)
      .join('\n');
    const expMd = workitem.testcaseSteps
      .filter((s) => s.expected.trim())
      .map((s, idx) => `${idx + 1}. ${s.expected.trim()}`)
      .join('\n');
    sections.push(
      `### 复现步骤\n${stepsMd}\n\n### 预期结果\n${expMd || '（待补充）'}\n\n### 实际结果\n（待补充）`
    );
  } else {
    sections.push(
      '### 复现步骤\n1. \n2. \n\n### 预期结果\n\n### 实际结果\n'
    );
  }

  if (
    workitem?.isTestcase &&
    workitem.preConditionMarkdown?.trim() &&
    !cleanReport.includes(workitem.preConditionMarkdown.trim())
  ) {
    sections.push(`### 用例前置条件参考\n${workitem.preConditionMarkdown.trim()}`);
  }

  return {
    subject: subject.slice(0, 120),
    description: sections.join('\n\n'),
  };
}

export function extractParentDir(filePath: string): string {
  const trimmed = (filePath || '').trim().replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx <= 0) return '';
  // Preserve Windows drive root `C:\`
  if (idx === 2 && /^[A-Za-z]:/.test(trimmed)) {
    return trimmed.slice(0, 3);
  }
  return trimmed.slice(0, idx);
}

export function normalizeDirGroupKey(dir: string): string {
  const clean = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(clean) ? clean.toLowerCase() : clean;
}

export function buildCopyableBugMarkdown(params: {
  subject: string;
  description: string;
  screenshotNames?: string[];
  screenshots?: Array<{ name: string; path: string }>;
  worktreePath?: string;
}): string {
  const parts = [`# ${params.subject.trim() || '缺陷单'}`, params.description.trim()];
  if (params.screenshots && params.screenshots.length > 0) {
    const groups: Array<{ key: string; dir: string; items: Array<{ name: string; path: string }> }> = [];
    const byKey = new Map<string, { key: string; dir: string; items: Array<{ name: string; path: string }> }>();
    for (const shot of params.screenshots) {
      const dir = extractParentDir(shot.path) || (params.worktreePath || '').trim();
      const key = dir ? normalizeDirGroupKey(dir) : '';
      let group = byKey.get(key);
      if (!group) {
        group = { key, dir, items: [] };
        byKey.set(key, group);
        groups.push(group);
      }
      group.items.push(shot);
    }
    if (groups.length === 1) {
      const only = groups[0];
      parts.push(
        `### 本地截图清单${only.dir ? `（目录：\`${only.dir}\`）` : ''}\n${only.items
          .map((s) => `- ${s.name}`)
          .join('\n')}`
      );
    } else {
      const groupedLines = groups
        .map((g) => {
          const header = g.dir ? `**目录：\`${g.dir}\`**` : '**未归类目录**';
          const files = g.items.map((s) => `- ${g.dir ? s.name : s.path}`).join('\n');
          return `${header}\n${files}`;
        })
        .join('\n\n');
      parts.push(`### 本地截图清单\n${groupedLines}`);
    }
  } else if (params.screenshotNames && params.screenshotNames.length > 0) {
    parts.push(
      `### 本地截图清单${params.worktreePath ? `（目录：\`${params.worktreePath}\`）` : ''}\n${params.screenshotNames
        .map((n) => `- ${n}`)
        .join('\n')}`
    );
  }
  return parts.filter(Boolean).join('\n\n');
}
