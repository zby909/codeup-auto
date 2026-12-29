import type { RunRecord, WorkitemSummary } from '../types';

const CLOSED_KEYWORDS = ['已关闭', '暂不修复', '已完成', 'Closed', "Won't Fix"];

export function isClosedStatus(name: string): boolean {
  return CLOSED_KEYWORDS.some(keyword => name.includes(keyword));
}

export function groupSidebarTasks(items: WorkitemSummary[], filtered: WorkitemSummary[]) {
  const localItems = items.filter((item) => item.isLocal);
  const visibleLocal = filtered.filter((item) => item.isLocal).sort((a, b) =>
    Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
    b.updatedAt - a.updatedAt || b.createdAt - a.createdAt
  );
  return {
    localItems,
    visibleLocal,
    visibleCloud: filtered.filter((item) => !item.isLocal),
    running: localItems.filter((item) => item.latestRun?.status === 'running').length,
    reviewing: localItems.filter((item) => item.latestRun?.status === 'waiting_review').length,
  };
}

export function syncTaskTitle(run: RunRecord, task: WorkitemSummary): RunRecord {
  return run.workitem_id === task.id && run.workitem_subject !== task.subject
    ? { ...run, workitem_subject: task.subject }
    : run;
}

export function mergeLocalTask(items: WorkitemSummary[], task: WorkitemSummary) {
  if (!items.some((item) => item.id === task.id)) return [task, ...items];
  return items.map((item) => item.id !== task.id ? item : {
    ...item,
    ...task,
    latestRun: item.latestRun && syncTaskTitle(item.latestRun, task),
    latestTestRun: item.latestTestRun && syncTaskTitle(item.latestTestRun, task),
  });
}

// Only retain writes made while a list request was pending. A later refresh remains authoritative.
export function createLocalTaskListSync<T extends { items: WorkitemSummary[] }>(
  fetchList: (project: string, sprint?: string) => Promise<T>
) {
  const pending = new Set<Map<string, WorkitemSummary | null>>();
  return {
    record(id: string, task: WorkitemSummary | null) {
      for (const changes of pending) changes.set(id, task);
    },
    async load(project: string, sprint?: string) {
      const changes = new Map<string, WorkitemSummary | null>();
      pending.add(changes);
      try {
        const result = await fetchList(project, sprint);
        let items = result.items;
        for (const [id, task] of changes) {
          items = task ? mergeLocalTask(items, task) : items.filter((item) => item.id !== id);
        }
        return { ...result, items };
      } finally {
        pending.delete(changes);
      }
    },
  };
}
