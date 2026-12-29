import type { QuickPromptPreset } from '../types';

export const DEFAULT_QUICK_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: '仅前端（接口先 Mock）',
    text: '仅负责前端实现；若后端接口尚未就绪，请先按需求定义清晰 TypeScript 类型与 Mock 占位，并在方案中列出接口契约。',
    source: 'system',
  },
  {
    label: '最小范围修改',
    text: '请严格控制修改范围，不做无关文件格式化或重构，保持项目既有代码风格与公共组件复用。',
    source: 'system',
  },
  {
    label: '浏览器测试复用调试端口',
    text: '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用或点击登录即可，一般无需新开空白浏览器或让用户手动重新登录。',
    source: 'system',
  },
];

export const DEFAULT_TESTCASE_QUICK_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: '按步骤实测并留关键截图',
    text: '严格按用例的前置条件、操作步骤与预期结果逐条实测，关键页面状态和失败现场必须截图，并在结果表格中逐条附截图链接。',
    source: 'system',
  },
  {
    label: '新开独立浏览器并行验证',
    text: '请新开独立空白浏览器（非无头可见窗口）执行本用例，不要复用本机共享调试端口，避免与其他并行测试窗口冲突。',
    source: 'system',
  },
  {
    label: '浏览器测试复用调试端口',
    text: '如需使用浏览器进行页面测试或复现，请优先连接本机已打开的浏览器调试端口（DevTools / CDP debugger 端口）；该浏览器一般已有登录态，直接复用或点击登录即可，一般无需新开空白浏览器或让用户手动重新登录。',
    source: 'system',
  },
  {
    label: '重点校验接口参数与返回码',
    text: '实测过程中同步观察 Network 请求或通过 Apifox CLI 核对接口请求参数、HTTP 状态码与响应体，若接口数据异常请记录具体 URL、Payload 与返回内容。',
    source: 'system',
  },
  {
    label: '输出结构化缺陷复现说明',
    text: '若本条用例实测失败，请额外输出一段可直接提缺陷单的结构化复现说明（含测试环境、前置条件、复现步骤、预期结果、实际结果与关键截图路径）。',
    source: 'system',
  },
];

export const QA_WORKITEM_QUICK_PROMPT_PRESETS: QuickPromptPreset[] = [
  {
    label: '按需求生成测试用例',
    text: '请基于当前需求正文、评论与附件，输出结构化测试用例清单（覆盖正向主流程、反向异常、边界值、权限与空态），包含：用例编号、标题、优先级、前置条件、操作步骤、预期结果。',
    source: 'system',
  },
  {
    label: '按 Bug 步骤实测验收',
    text: '请严格按该缺陷单的描述与最新评论，在测试环境中实际复现并验证是否已修复；附上关键截图与接口现象，并明确给出「验证通过 / 验证不通过（需打回）」结论。',
    source: 'system',
  },
];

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
