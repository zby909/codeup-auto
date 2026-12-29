import type { RunEventRecord } from '../types';

// A snapshot contains sparse, older conversation entries followed by one loaded
// window. Only gaps within or after that window need to be caught up on reconnect.
export function contiguousWindowEnd(events: RunEventRecord[], windowStartSeq: number): number {
  if (!windowStartSeq) return 0;
  let end = windowStartSeq - 1;
  for (const event of events) {
    if (event.seq < windowStartSeq) continue;
    if (event.seq !== end + 1) break;
    end = event.seq;
  }
  return end;
}

// Hidden panes keep their DOM and drafts. On reveal, always render the current event window.
export function samePaneProps<T extends { visible?: boolean; events: RunEventRecord[] }>(prev: T, next: T): boolean {
  const hidden = prev.visible === false && next.visible === false;
  const keys = Object.keys(next) as (keyof T)[];
  return keys.length === Object.keys(prev).length && keys.every(key =>
    Object.hasOwn(prev, key) && ((hidden && (key === 'events' || key === 'eventsMeta')) || Object.is(prev[key], next[key]))
  );
}

export function mergeEventsBySeq(
  runId: string,
  base: RunEventRecord[],
  incoming: RunEventRecord[]
): RunEventRecord[] {
  // base is the sorted, deduplicated list for a single run. Live SSE batches
  // normally append in order, so avoid rebuilding the whole map on every flush.
  const current = base[0]?.run_id === runId ? base : [];
  if (!incoming.length) return current;
  const lastSeq = current.at(-1)?.seq ?? 0;
  if (incoming.every((ev, i) =>
    ev.run_id === runId && ev.seq > (i === 0 ? lastSeq : incoming[i - 1].seq)
  )) {
    return current.concat(incoming);
  }
  const bySeq = new Map<number, RunEventRecord>();
  for (const ev of current) bySeq.set(ev.seq, ev);
  for (const ev of incoming) {
    if (ev.run_id === runId) bySeq.set(ev.seq, ev);
  }
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}
