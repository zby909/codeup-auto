function stripLeadingBullet(line: string): string {
  return line.replace(/^[ \t]*(?:[-*•][ \t]+)?/, '').trimEnd();
}

function findPresetBlockMatches(lines: string[], presetLines: string[]): Array<{ start: number; end: number }> {
  const matches: Array<{ start: number; end: number }> = [];
  if (presetLines.length === 0) return matches;

  const firstExpected = stripLeadingBullet(presetLines[0]);
  const restExpected = presetLines.slice(1).map((l) => l.trim());

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    if (i + presetLines.length > lines.length) continue;

    // Must match the ENTIRE line (either `- <preset>` or standalone `<preset>`), never a substring inside a sentence
    const candidateFirst = stripLeadingBullet(lines[i]);
    if (candidateFirst !== firstExpected) continue;

    let allMatch = true;
    for (let k = 0; k < restExpected.length; k += 1) {
      if (lines[i + 1 + k].trim() !== restExpected[k]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      matches.push({ start: i, end: i + presetLines.length });
      i += presetLines.length - 1;
    }
  }
  return matches;
}

export function hasPresetInText(current: string, presetText: string): boolean {
  const normPreset = presetText.replace(/\r\n/g, '\n').trim();
  if (!normPreset) return false;
  const lines = current.replace(/\r\n/g, '\n').split('\n');
  const presetLines = normPreset.split('\n');
  return findPresetBlockMatches(lines, presetLines).length > 0;
}

/**
 * Toggle a quick-prompt snippet inside a multiline notes / prompt textarea.
 * - Matches ONLY standalone full lines / bullet items (`- <preset>` or `<preset>`), ignoring fenced code blocks,
 *   so handwritten sentences containing the same phrase as a substring are NEVER corrupted.
 * - Preserves surrounding paragraph spacing and indentation untouched.
 */
export function togglePresetInText(
  current: string,
  presetText: string
): { next: string; removed: boolean } {
  const normPreset = presetText.replace(/\r\n/g, '\n').trim();
  if (!normPreset) return { next: current, removed: false };

  const normCurrent = current.replace(/\r\n/g, '\n');
  const lines = normCurrent.split('\n');
  const presetLines = normPreset.split('\n');
  const matches = findPresetBlockMatches(lines, presetLines);

  if (matches.length > 0) {
    const removeIdx = new Set<number>();
    for (const m of matches) {
      for (let i = m.start; i < m.end; i += 1) {
        removeIdx.add(i);
      }
    }
    const kept = lines.filter((_, i) => !removeIdx.has(i));
    // Only strip leading/trailing empty lines created at boundaries of removed blocks
    while (kept.length > 0 && kept[0].trim() === '' && removeIdx.has(0)) {
      kept.shift();
    }
    while (kept.length > 0 && kept[kept.length - 1].trim() === '' && removeIdx.has(lines.length - 1)) {
      kept.pop();
    }
    const next = kept.every((l) => l.trim() === '') ? '' : kept.join('\n');
    return { next, removed: true };
  }

  const trimmedEnd = normCurrent.replace(/[ \t\n]+$/, '');
  const next = trimmedEnd ? `${trimmedEnd}\n- ${normPreset}` : `- ${normPreset}`;
  return { next, removed: false };
}
