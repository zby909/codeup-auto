import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateOptionalCliArg } from '../runners/context-sync.js';
import { killChildProcessTree, resolveCliSpawnSpec, shouldHideChildWindow, type CliSpawnSpec } from '../runners/detect.js';
import { ensureRunnerModelsCatalog } from '../runners/models.js';
import { resolveSystemProxyEnv } from '../runners/proxy.js';

export type DraftDeliveryTarget = 'commit' | 'comment' | 'all';
export type DraftDeliverySource = 'openai' | 'pi' | 'codex' | 'claude' | 'template';

function safeRmSync(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore temp file cleanup errors (e.g. Windows EBUSY)
  }
}

function hasTargetDraft(
  parsed: Partial<DraftDeliveryOutput> | null,
  target: DraftDeliveryTarget
): parsed is Partial<DraftDeliveryOutput> {
  if (!parsed) return false;
  if (target === 'commit') return Boolean(parsed.commitMessage);
  if (target === 'comment') return Boolean(parsed.commentBody);
  return Boolean(parsed.commitMessage || parsed.commentBody);
}

export interface DraftDeliveryInput {
  workitemSerial: string;
  workitemSubject: string;
  workitemType: string;
  summary: string;
  diffPatch: string;
  files: Array<{ path: string; status: string; additions: number; deletions: number }>;
  target?: DraftDeliveryTarget;
}

export interface DraftDeliveryOutput {
  commitMessage: string;
  mrTitle: string;
  commentBody: string;
  usedLlm: boolean;
  source: DraftDeliverySource;
  target: DraftDeliveryTarget;
}

function buildDraftPrompt(input: DraftDeliveryInput, target: DraftDeliveryTarget): string {
  const filesText =
    input.files.length > 0
      ? input.files
          .slice(0, 40)
          .map((f) => `- [${f.status}] ${f.path} (+${f.additions}/-${f.deletions})`)
          .join('\n')
      : '（无文件列表）';
  const prefixHint =
    input.workitemType.includes('缺陷') || input.workitemType.toLowerCase().includes('bug')
      ? 'fix'
      : 'feat';

  const targetInstructions =
    target === 'commit'
      ? `请只输出一个合法 JSON 对象（不要任何 Markdown 代码块包裹或多余解释），包含两个字符串字段：
- commitMessage: 符合 Conventional Commits 规范的一行中文提交信息，必须带单号 ${input.workitemSerial}（例如 "${prefixHint}(${input.workitemSerial}): 根据实际代码改动提炼核心变更点"），控制在 72 字以内，要概括具体代码改动而不要机械照抄需求标题。
- mrTitle: 简洁清晰的 MR 标题（带单号 [${input.workitemSerial}]）。`
      : target === 'comment'
        ? `请只输出一个合法 JSON 对象（不要任何 Markdown 代码块包裹或多余解释），包含一个字符串字段：
- commentBody: 发在云效工作项评论区的中文 Markdown 总结（面向研发与测试同事，清晰列出：1. 修改内容/根因；2. 关键改动点；3. 建议测试验证点），简洁实用，控制在 220 字以内。`
        : `请只输出一个合法 JSON 对象（不要任何 Markdown 代码块包裹或多余解释），包含三个字符串字段：
- commitMessage: 符合 Conventional Commits 规范的一行中文提交信息，带单号 ${input.workitemSerial}（例如 "${prefixHint}(${input.workitemSerial}): 概括实际代码改动"），不超过 72 字。
- mrTitle: 简洁清晰的 MR 标题（带单号 [${input.workitemSerial}]）。
- commentBody: 发在云效工作项评论区的中文 Markdown 总结（说明修改方案/根因、关键改动要点、建议测试验证点，控制在 220 字以内）。`;

  return `你是一个资深研发交付助手。请结合以下云效工作项信息与真实 Git 代码改动完成生成任务。

${targetInstructions}

工作项: [${input.workitemSerial}] (${input.workitemType || '任务'}) ${input.workitemSubject}
AI 执行摘要: ${input.summary ? input.summary.slice(0, 1500) : '（无摘要，请直接依据下方改动文件与 Diff 提炼）'}
改动文件 (${input.files.length} 个):
${filesText}
Git Diff 片段:
${input.diffPatch.slice(0, target === 'commit' ? 5000 : 7000)}`;
}

function extractJsonObject(raw: string): Partial<DraftDeliveryOutput> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        return {
          commitMessage:
            typeof parsed.commitMessage === 'string' ? parsed.commitMessage.trim() : undefined,
          mrTitle: typeof parsed.mrTitle === 'string' ? parsed.mrTitle.trim() : undefined,
          commentBody:
            typeof parsed.commentBody === 'string' ? parsed.commentBody.trim() : undefined,
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function runDraftCli(
  runner: 'pi' | 'codex' | 'claude',
  spec: CliSpawnSpec,
  args: string[],
  stdin?: string,
  outputFile?: string
): Promise<Partial<DraftDeliveryOutput> | null> {
  return new Promise((resolve) => {
    const child = spawn(spec.command, [...spec.prefixArgs, ...args], {
      cwd: os.tmpdir(),
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: shouldHideChildWindow(),
      env: { ...process.env, ...resolveSystemProxyEnv() },
      stdio: 'pipe',
    });
    child.stdin.on('error', () => {}); // A CLI can exit before it consumes the prompt.
    child.stdin.end(stdin);
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      if (out.length < 64_000) out += text.slice(0, 64_000 - out.length);
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      if (err.length < 32_000) err += text.slice(0, 32_000 - err.length);
    });

    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      console.warn(`[draft-delivery] ${runner} CLI timed out after 45s`);
      killChildProcessTree(child);
      resolve(null);
    }, 45_000);
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.warn(`[draft-delivery] ${runner} CLI spawn error:`, error.message);
      resolve(null);
    });
    child.once('close', (code) => {
      if (settled) return;
      clearTimeout(timer);
      if (code !== 0) {
        console.warn(`[draft-delivery] ${runner} CLI exited ${code}: ${err.trim().slice(-200)}`);
        resolve(null);
        return;
      }
      if (outputFile) {
        try {
          out = fs.readFileSync(outputFile, 'utf8').trim() || out;
        } catch {
          // Older Codex versions may only write to stdout.
        }
      }
      const parsed = extractJsonObject(out);
      if (!parsed) console.warn(`[draft-delivery] ${runner} CLI output not valid JSON`);
      resolve(parsed);
    });
  });
}

async function runPiDraftLlm(prompt: string): Promise<Partial<DraftDeliveryOutput> | null> {
  const spec = resolveCliSpawnSpec('pi');
  if (!spec || spec.shell) return null;
  const catalog = await ensureRunnerModelsCatalog('pi').catch(() => null);
  const piModels = catalog?.models?.pi || [];
  // Prefer faster light model for quick delivery draft if available, else default
  const rawFastModel =
    piModels.find((m) => /mini|flash|haiku|lite|fast/i.test(m.id))?.id ||
    catalog?.defaults?.pi ||
    '';
  let fastModel = '';
  if (rawFastModel) {
    try {
      fastModel = validateOptionalCliArg('Pi 草稿模型', rawFastModel) || '';
    } catch {
      fastModel = '';
    }
  }

  const tmpFile = path.join(os.tmpdir(), `codeup-draft-${randomUUID()}.txt`);
  try {
    fs.writeFileSync(tmpFile, prompt, 'utf8');
    const args = ['--print', '--no-session', '--no-tools', '--no-mcp', '--thinking', 'low'];
    if (fastModel) args.push('--model', fastModel);
    args.push('--', `@${tmpFile}`, '请严格按照附带文件内容只输出 JSON 对象。');
    return await runDraftCli('pi', spec, args);
  } finally {
    safeRmSync(tmpFile);
  }
}

async function runCodexDraftLlm(prompt: string): Promise<Partial<DraftDeliveryOutput> | null> {
  const spec = resolveCliSpawnSpec('codex');
  if (!spec || spec.shell) return null;
  const tmpOut = path.join(os.tmpdir(), `codeup-codex-draft-${randomUUID()}.txt`);
  try {
    const args = [
      'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
      '-c', 'mcp_servers={}', '-c', 'model_reasoning_effort="low"', '-o', tmpOut, '-',
    ];
    return await runDraftCli('codex', spec, args, prompt, tmpOut);
  } finally {
    safeRmSync(tmpOut);
  }
}

async function runClaudeDraftLlm(prompt: string): Promise<Partial<DraftDeliveryOutput> | null> {
  const spec = resolveCliSpawnSpec('claude');
  if (!spec || spec.shell) return null;
  const args = [
    '-p', '--output-format', 'text', '--permission-mode', 'plan',
    '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--disallowedTools',
    'Bash,PowerShell,Edit,Write,MultiEdit,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch',
  ];
  return runDraftCli('claude', spec, args, prompt);
}

export async function generateDeliveryDraft(
  input: DraftDeliveryInput
): Promise<DraftDeliveryOutput> {
  const target = input.target || 'all';
  const fallback = buildFallbackDraft(input, target);
  const prompt = buildDraftPrompt(input, target);

  for (const [source, generate] of [
    ['pi', runPiDraftLlm],
    ['codex', runCodexDraftLlm],
    ['claude', runClaudeDraftLlm],
  ] as const) {
    const parsed = await generate(prompt).catch((error) => {
      console.warn(`[draft-delivery] ${source} failed:`, error instanceof Error ? error.message : error);
      return null;
    });
    if (!hasTargetDraft(parsed, target)) continue;
    return {
      commitMessage: parsed.commitMessage || fallback.commitMessage,
      mrTitle: parsed.mrTitle || fallback.mrTitle,
      commentBody: parsed.commentBody || fallback.commentBody,
      usedLlm: true,
      source,
      target,
    };
  }
  return fallback;
}

function buildFallbackDraft(
  input: DraftDeliveryInput,
  target: DraftDeliveryTarget
): DraftDeliveryOutput {
  const prefix =
    input.workitemType.includes('缺陷') || input.workitemType.toLowerCase() === 'bug'
      ? 'fix'
      : 'feat';
  const cleanSubject = input.workitemSubject.replace(/\s+/g, ' ').trim();
  const topFiles = input.files
    .slice(0, 2)
    .map((f) => path.basename(f.path))
    .join(', ');
  const commitMessage =
    topFiles && input.files.length > 0
      ? `${prefix}(${input.workitemSerial}): ${cleanSubject} (${topFiles}${input.files.length > 2 ? ` 等 ${input.files.length} 个文件` : ''})`
      : `${prefix}(${input.workitemSerial}): ${cleanSubject}`;
  const mrTitle = `[${input.workitemSerial}] ${cleanSubject}`;
  const fileLines = input.files
    .slice(0, 12)
    .map((f) => `- \`${f.path}\` (+${f.additions}/-${f.deletions})`)
    .join('\n');
  const commentBody = [
    `已完成 **${input.workitemSerial}** 的代码修改。`,
    '',
    input.summary ? `**修改摘要**\n${input.summary.slice(0, 500)}` : '',
    fileLines ? `\n**变更文件**\n${fileLines}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    commitMessage,
    mrTitle,
    commentBody,
    usedLlm: false,
    source: 'template',
    target,
  };
}
