import type { RunRecord, RunStatus } from '../types';

export interface RunNotificationPayload {
  title: string;
  body: string;
  tag: string;
  targetTab: 'stream' | 'diff';
}

export function buildRunFinishedNotification(run: RunRecord): RunNotificationPayload | null {
  if (run.status !== 'waiting_review' && run.status !== 'failed') return null;
  const isTestcase = run.workitem_id.startsWith('tc:');
  const isNonGit = isTestcase || !run.branch_name;

  let title: string;
  if (run.status === 'failed') {
    title = `[${run.workitem_serial}] ${isTestcase ? 'AI 测试执行异常' : 'AI 执行异常'}`;
  } else if (isTestcase) {
    title = `[${run.workitem_serial}] ${run.mode === 'plan' ? 'AI 用例分析已完成' : 'AI 测试已完成'}`;
  } else {
    title = `[${run.workitem_serial}] ${run.mode === 'plan' ? 'AI 方案已生成' : 'AI 编码完成，待验收'}`;
  }

  const body =
    run.status === 'failed'
      ? run.error_message || run.workitem_subject
      : `${run.runner.toUpperCase()} · ${run.workitem_subject}`;

  return {
    title,
    body,
    tag: `codeup-run-${run.id}-${run.status}-${run.updated_at}`,
    targetTab:
      !isNonGit && run.status === 'waiting_review' && run.mode === 'execute' ? 'diff' : 'stream',
  };
}

/**
 * Records the latest status for a run and returns a desktop notification payload
 * strictly when the run transitions out of an active ('running' | 'queued') state
 * into 'waiting_review' or 'failed', deduplicated per completion timestamp.
 */
export function observeRunStatusTransition(
  statusMap: Record<string, RunStatus>,
  notifiedKeys: Set<string>,
  run: RunRecord
): RunNotificationPayload | null {
  const prevStatus = statusMap[run.id];
  statusMap[run.id] = run.status;

  if (
    (prevStatus !== 'running' && prevStatus !== 'queued') ||
    (run.status !== 'waiting_review' && run.status !== 'failed')
  ) {
    return null;
  }

  const payload = buildRunFinishedNotification(run);
  if (!payload || notifiedKeys.has(payload.tag)) {
    return null;
  }

  notifiedKeys.add(payload.tag);
  if (notifiedKeys.size > 300) {
    const first = notifiedKeys.values().next().value;
    if (first !== undefined) notifiedKeys.delete(first);
  }
  return payload;
}
