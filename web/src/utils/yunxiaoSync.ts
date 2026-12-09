import type { RunRecord, WorkitemDetail, YunxiaoComment } from '../types';

const IMAGE_EXTS_SET = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

/**
 * Deterministic 64-bit content fingerprint matching server/src/runners/context-sync.ts bit-for-bit.
 */
export function contentFingerprint(text: string): string {
  const input = text || '';
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i & 0xff) << 16);
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  h1 ^= input.length;
  h1 = Math.imul(h1, 0x01000193);
  h2 ^= input.length;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

interface SyncedYunxiaoState {
  subject: string;
  descriptionHash: string;
  descriptionLen: number;
  commentHashes: Record<string, string>;
  imageFileIds: string[];
  attachmentIds: string[];
  updatedAt?: number;
}

function parseSyncedYunxiaoState(raw: string | null | undefined): SyncedYunxiaoState | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SyncedYunxiaoState>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.descriptionHash !== 'string') {
      return null;
    }
    return {
      subject: typeof parsed.subject === 'string' ? parsed.subject : '',
      descriptionHash: parsed.descriptionHash,
      descriptionLen: typeof parsed.descriptionLen === 'number' ? parsed.descriptionLen : 0,
      commentHashes:
        parsed.commentHashes && typeof parsed.commentHashes === 'object'
          ? (parsed.commentHashes as Record<string, string>)
          : {},
      imageFileIds: Array.isArray(parsed.imageFileIds)
        ? parsed.imageFileIds.filter((x): x is string => typeof x === 'string')
        : [],
      attachmentIds: Array.isArray(parsed.attachmentIds)
        ? parsed.attachmentIds.filter((x): x is string => typeof x === 'string')
        : [],
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

function extFromName(name: string, suffix?: string): string {
  if (suffix && suffix.trim()) return suffix.trim().replace(/^\./, '').toLowerCase();
  const idx = (name || '').lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function hashComment(c: YunxiaoComment): string {
  const imgs = (c.images || []).map((i) => i.fileId).sort().join(',');
  return contentFingerprint(`${(c.content || '').trim()}\0${imgs}`);
}

export interface PendingYunxiaoSyncInfo {
  hasPending: boolean;
  summary: string;
  detailIsStale: boolean;
}

const EMPTY_INFO: PendingYunxiaoSyncInfo = {
  hasPending: false,
  summary: '',
  detailIsStale: false,
};

/**
 * Compare the loaded Yunxiao workitem detail against activeRun.synced_yunxiao_state.
 * - Never false-positives when only Yunxiao status/assignee changes.
 * - Detects when the UI's cached detail is older than what the backend already synced.
 * - Supports legacy runs created before synced_yunxiao_state existed.
 */
export function inspectPendingYunxiaoSync(
  detail: WorkitemDetail | null | undefined,
  run: RunRecord | null | undefined
): PendingYunxiaoSyncInfo {
  if (!detail || !run || run.workitem_id !== detail.id) return EMPTY_INFO;
  if (detail.isLocal || detail.id.startsWith('local-') || detail.id.startsWith('mock-')) {
    return EMPTY_INFO;
  }

  const allImageIds = new Set<string>();
  for (const img of detail.images || []) {
    if (img?.fileId) allImageIds.add(img.fileId);
  }
  for (const c of detail.comments || []) {
    for (const img of c.images || []) {
      if (img?.fileId) allImageIds.add(img.fileId);
    }
  }
  const nonImageAtts: Array<{ id: string; createdAt?: number }> = [];
  for (const att of detail.attachments || []) {
    if (!att?.id) continue;
    if (IMAGE_EXTS_SET.has(extFromName(att.name, att.suffix))) {
      allImageIds.add(att.id);
    } else {
      nonImageAtts.push(att);
    }
  }

  const synced = parseSyncedYunxiaoState(run.synced_yunxiao_state);
  if (synced) {
    const detailCommentIds = new Set((detail.comments || []).map((c) => c.id).filter(Boolean));
    const detailAttIds = new Set(nonImageAtts.map((a) => a.id));
    const detailIsStale = Boolean(
      (synced.updatedAt && detail.updatedAt && detail.updatedAt < synced.updatedAt) ||
        Object.keys(synced.commentHashes).some((id) => !detailCommentIds.has(id)) ||
        synced.attachmentIds.some((id) => !detailAttIds.has(id))
    );
    if (detailIsStale) {
      return { hasPending: false, summary: '', detailIsStale: true };
    }

    const parts: string[] = [];
    const latestSubject = (detail.subject || '').trim();
    if (latestSubject && synced.subject.trim() && latestSubject !== synced.subject.trim()) {
      parts.push('标题');
    }
    const latestDesc = (detail.descriptionMarkdown || '').trim();
    if (contentFingerprint(latestDesc) !== synced.descriptionHash) {
      parts.push('描述');
    }
    const changedCommentsCount = (detail.comments || []).filter((c) => {
      if (!c.id) return false;
      const prevHash = synced.commentHashes[c.id];
      return !prevHash || prevHash !== hashComment(c);
    }).length;
    if (changedCommentsCount > 0) {
      parts.push(`${changedCommentsCount} 条评论`);
    }
    const prevImgSet = new Set(synced.imageFileIds);
    let newImgCount = 0;
    for (const id of allImageIds) {
      if (!prevImgSet.has(id)) newImgCount++;
    }
    if (newImgCount > 0) {
      parts.push(`${newImgCount} 张截图`);
    }
    const prevAttSet = new Set(synced.attachmentIds);
    const newAttCount = nonImageAtts.filter((a) => !prevAttSet.has(a.id)).length;
    if (newAttCount > 0) {
      parts.push(`${newAttCount} 个附件`);
    }

    return {
      hasPending: parts.length > 0,
      summary: parts.join('、'),
      detailIsStale: false,
    };
  }

  // Legacy run fallback (created before synced_yunxiao_state existed)
  const baselineTs = run.created_at || 0;
  const parts: string[] = [];
  const latestSubject = (detail.subject || '').trim();
  if (latestSubject && run.workitem_subject?.trim() && latestSubject !== run.workitem_subject.trim()) {
    parts.push('标题');
  }
  const modifiedAfterStart = Boolean(
    baselineTs > 0 && detail.updatedAt && detail.updatedAt > baselineTs + 1000
  );
  if (modifiedAfterStart && (detail.descriptionMarkdown || '').trim()) {
    parts.push('描述 / 截图');
  }
  const newCommentsCount = (detail.comments || []).filter(
    (c) => Boolean(c.createdAt && baselineTs > 0 && c.createdAt > baselineTs + 1000)
  ).length;
  if (newCommentsCount > 0) {
    parts.push(`${newCommentsCount} 条新评论`);
  }
  const newAttCount = nonImageAtts.filter(
    (a) => Boolean(a.createdAt && baselineTs > 0 && a.createdAt > baselineTs + 1000)
  ).length;
  if (newAttCount > 0) {
    parts.push(`${newAttCount} 个新附件`);
  }

  return {
    hasPending: parts.length > 0,
    summary: parts.join('、'),
    detailIsStale: false,
  };
}
