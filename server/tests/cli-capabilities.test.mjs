import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgyStreamProcessor,
  extractUnemittedAgyResultResponse,
} from '../dist/runners/agy.js';
import {
  parseCodexMcpServersToml,
  parseCodexPluginsToml,
  parseSkillFrontmatter,
  sanitizeMcpCommand,
  sanitizeMcpUrl,
  scanCliGlobalCapabilities,
} from '../dist/runners/capabilities.js';

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('parseSkillFrontmatter handles YAML block scalars, quotes, and fallback names', () => {
  const multiline = [
    '---',
    'name: "deploy-helper"',
    'description: >-',
    '  Deploy static sites to StackNest',
    '  with automated preview checks.',
    '---',
    '# Body',
  ].join('\n');
  assert.deepEqual(parseSkillFrontmatter(multiline, 'fallback'), {
    name: 'deploy-helper',
    description: 'Deploy static sites to StackNest with automated preview checks.',
  });

  assert.deepEqual(parseSkillFrontmatter('# Plain markdown without frontmatter', 'my-skill'), {
    name: 'my-skill',
    description: '',
  });
});

test('sanitizeMcpCommand and sanitizeMcpUrl strip paths, args, credentials, and query secrets', () => {
  assert.equal(sanitizeMcpCommand('C:\\Program Files\\nodejs\\node.exe'), 'node.exe');
  assert.equal(
    sanitizeMcpCommand('C:\\Program Files\\nodejs\\node.exe C:\\secret\\run.js --token=xyz'),
    'node.exe'
  );
  assert.equal(sanitizeMcpCommand('npx --api-key=secret-123'), 'npx');
  assert.equal(
    sanitizeMcpUrl('https://user:pass@mcp.example.com/v1/mcp?token=supersecret#frag'),
    'https://mcp.example.com/v1/mcp'
  );
  assert.equal(sanitizeMcpUrl('javascript:alert(1)'), undefined);
});

test('scanCliGlobalCapabilities scans agy user skills, installed plugins, and MCPs without listing plugin-internal skills', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-cap-agy-'));
  try {
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'skills', 'apifox-cli', 'SKILL.md'),
      '---\nname: apifox-cli\ndescription: Manage Apifox specs\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'antigravity-cli', 'skills', 'cli-global-skill', 'SKILL.md'),
      '---\nname: cli-global-skill\ndescription: AGY CLI global skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'skills', 'gemini-shared', 'SKILL.md'),
      '---\nname: gemini-shared\ndescription: Gemini shared skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.agents', 'skills', 'stacknest-deploy', 'SKILL.md'),
      '---\nname: stacknest-deploy\ndescription: Shared agents skill\n---\n'
    );
    // Duplicate in ~/.agents/skills should lose to ~/.gemini/config/skills
    writeFileEnsure(
      path.join(tmpHome, '.agents', 'skills', 'apifox-cli', 'SKILL.md'),
      '---\nname: apifox-cli\ndescription: Duplicate shared copy\n---\n'
    );
    // Built-in should NEVER be included
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'antigravity', 'builtin', 'skills', 'internal-only', 'SKILL.md'),
      '---\nname: internal-only\ndescription: Built-in skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'cli-builtin', 'SKILL.md'),
      '---\nname: cli-builtin\ndescription: CLI built-in skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'chrome-devtools': {
            command: 'C:\\Program Files\\nodejs\\node.exe',
            args: ['server.js', '--token=TOP_SECRET_AGY'],
            env: { SECRET_KEY: 'DO_NOT_EXPOSE' },
          },
        },
      })
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'config.json'),
      JSON.stringify({
        plugins: {
          figma: { enabled: true },
          'disabled-plugin': { enabled: false },
        },
      })
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'plugins', 'figma', 'plugin.json'),
      JSON.stringify({ name: 'figma', displayName: 'Figma', version: '2.2.0', description: 'Figma plugin' })
    );
    // Plugin-internal skills should NOT be listed under skills
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'plugins', 'figma', 'skills', 'figma-use', 'SKILL.md'),
      '---\nname: figma-use\ndescription: Use Figma MCP\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'plugins', 'figma', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          figma: {
            serverUrl: 'https://mcp.figma.com/mcp?secret=hide-me',
            headers: { Authorization: 'Bearer REAL_TOKEN' },
          },
        },
      })
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'plugins', 'disabled-plugin', 'plugin.json'),
      JSON.stringify({ name: 'disabled-plugin', displayName: 'Disabled Tool', version: '0.1.0' })
    );
    writeFileEnsure(
      path.join(tmpHome, '.gemini', 'config', 'plugins', 'disabled-plugin', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { disabled_mcp: { command: 'npx' } } })
    );

    const cap = scanCliGlobalCapabilities('agy', { homeDir: tmpHome });
    assert.deepEqual(
      cap.skills.map((s) => `${s.source}:${s.name}`).sort(),
      [
        'shared:gemini-shared',
        'shared:stacknest-deploy',
        'user:apifox-cli',
        'user:cli-global-skill',
      ]
    );
    const apifoxSkill = cap.skills.find((s) => s.name === 'apifox-cli');
    assert.equal(apifoxSkill?.path, '~/.gemini/config/skills/apifox-cli');
    assert.equal(apifoxSkill?.description, 'Manage Apifox specs');

    assert.equal(cap.plugins.length, 2);
    assert.equal(cap.plugins[0].name, 'Figma');
    assert.equal(cap.plugins[0].enabled, true);
    assert.equal(cap.plugins[0].version, '2.2.0');
    assert.equal(cap.plugins[0].path, '~/.gemini/config/plugins/figma');
    assert.equal(cap.plugins[1].name, 'Disabled Tool');
    assert.equal(cap.plugins[1].enabled, false);

    assert.equal(cap.mcps.length, 2);
    const chrome = cap.mcps.find((m) => m.name === 'chrome-devtools');
    const figma = cap.mcps.find((m) => m.name === 'figma');
    assert.equal(chrome?.transport, 'stdio');
    assert.equal(chrome?.target, 'node.exe');
    assert.equal(figma?.transport, 'http');
    assert.equal(figma?.target, 'https://mcp.figma.com/mcp');
    assert.equal(figma?.source, 'plugin');

    const serialized = JSON.stringify(cap);
    assert.equal(serialized.includes('TOP_SECRET_AGY'), false);
    assert.equal(serialized.includes('DO_NOT_EXPOSE'), false);
    assert.equal(serialized.includes('REAL_TOKEN'), false);
    assert.equal(serialized.includes('hide-me'), false);
    assert.equal(serialized.includes('internal-only'), false);
    assert.equal(serialized.includes('cli-builtin'), false);
    assert.equal(serialized.includes('figma-use'), false);
    assert.equal(serialized.includes('disabled_mcp'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('scanCliGlobalCapabilities scans codex skills, plugins (remote/bundled/runtime), and config.toml MCPs without leaking secrets', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-cap-codex-'));
  try {
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'skills', 'custom-codex', 'SKILL.md'),
      '---\nname: custom-codex\ndescription: Personal Codex skill\n---\n'
    );
    // Built-in .system should be skipped
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'skills', '.system', 'skill-creator', 'SKILL.md'),
      '---\nname: skill-creator\ndescription: System skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.agents', 'skills', 'shared-tool', 'SKILL.md'),
      '---\nname: shared-tool\ndescription: Shared agent skill\n---\n'
    );

    // Remote installed plugin (Figma) with .codex-remote-plugin-install.json + .mcp.json + internal skill
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-curated-remote', 'figma', '.codex-remote-plugin-install.json'),
      JSON.stringify({ schema_version: 1, remote_plugin_id: 'plugin_figma' })
    );
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-curated-remote', 'figma', '25.0.0', '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'figma',
        version: '25.0.0',
        mcpServers: './.mcp.json',
        interface: { displayName: 'Figma', shortDescription: 'Create designs, ship to code' },
      })
    );
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-curated-remote', 'figma', '25.0.0', '.mcp.json'),
      JSON.stringify({ mcpServers: { figma: { url: 'https://mcp.figma.com/mcp?tok=HIDE' } } })
    );
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-curated-remote', 'figma', '25.0.0', 'skills', 'figma-inner', 'SKILL.md'),
      '---\nname: figma-inner\ndescription: Should not appear in skills\n---\n'
    );

    // Bundled & runtime plugins + backup dir that must be ignored
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-bundled', 'browser', '26.1201.41126', '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'browser', version: '26.1201.41126', interface: { displayName: 'Browser', shortDescription: 'In-app browser' } })
    );
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-bundled', 'computer-use', '26.1201.41126', '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'computer-use', version: '26.1201.41126', interface: { displayName: 'Computer Use' } })
    );
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-bundled', 'plugin-backup-ABC123', '1.0.0', '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'backup-ignored' })
    );
    writeFileEnsure(
      path.join(tmpHome, '.codex', 'plugins', 'cache', 'openai-primary-runtime', 'pdf', '26.1130.10127', '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'pdf', version: '26.1130.10127', interface: { displayName: 'PDF' } })
    );

    const tomlPath = path.join(tmpHome, '.codex', 'config.toml');
    writeFileEnsure(
      tomlPath,
      [
        '[plugins."browser@openai-bundled"]',
        'enabled = true',
        '',
        '[plugins."computer-use@openai-bundled"]',
        'enabled = false',
        '',
        '[plugins."pdf@openai-primary-runtime"]',
        'enabled = true',
        '',
        '[mcp_servers]',
        '[mcp_servers.Framelink_Figma_MCP]',
        'command = "npx"',
        'args = ["-y", "figma-developer-mcp", "--figma-api-key=figd_SUPER_SECRET"]',
        'enabled = false # disabled by user',
        '',
        '[mcp_servers."remote.docs"]',
        'url = "https://docs.example.com/mcp?api_key=LEAK_ME"',
        'enabled = true',
        '',
        '[mcp_servers."remote.docs".http_headers]',
        'Authorization = "Bearer HEADER_SECRET"',
        '',
        '[mcp_servers.node_repl]',
        "command = 'C:\\Tools\\node_repl.exe'",
        '[mcp_servers.node_repl.env]',
        'TOKEN = "ENV_SECRET"',
      ].join('\n')
    );

    const parsedPluginStates = parseCodexPluginsToml(fs.readFileSync(tomlPath, 'utf8'));
    assert.equal(parsedPluginStates.get('browser@openai-bundled'), true);
    assert.equal(parsedPluginStates.get('computer-use@openai-bundled'), false);

    const cap = scanCliGlobalCapabilities('codex', { homeDir: tmpHome });
    assert.deepEqual(
      cap.skills.map((s) => `${s.source}:${s.name}`),
      ['user:custom-codex', 'shared:shared-tool']
    );
    assert.equal(cap.skills[1].path, '~/.agents/skills/shared-tool');

    assert.deepEqual(
      cap.plugins.map((p) => `${p.source}:${p.name}:${p.enabled}`),
      ['remote:Figma:true', 'bundled:Browser:true', 'runtime:PDF:true', 'bundled:Computer Use:false']
    );
    assert.equal(cap.plugins[0].path, '~/.codex/plugins/cache/openai-curated-remote/figma/25.0.0');

    assert.equal(cap.mcps.length, 4);
    const framelink = cap.mcps.find((m) => m.name === 'Framelink_Figma_MCP');
    const docs = cap.mcps.find((m) => m.name === 'remote.docs');
    const repl = cap.mcps.find((m) => m.name === 'node_repl');
    const figmaMcp = cap.mcps.find((m) => m.name === 'figma');
    assert.equal(framelink?.enabled, false);
    assert.equal(framelink?.target, 'npx');
    assert.equal(docs?.enabled, true);
    assert.equal(docs?.transport, 'http');
    assert.equal(docs?.target, 'https://docs.example.com/mcp');
    assert.equal(repl?.enabled, true);
    assert.equal(repl?.target, 'node_repl.exe');
    assert.equal(figmaMcp?.source, 'plugin');
    assert.equal(figmaMcp?.target, 'https://mcp.figma.com/mcp');

    const serialized = JSON.stringify(cap);
    assert.equal(serialized.includes('figd_SUPER_SECRET'), false);
    assert.equal(serialized.includes('LEAK_ME'), false);
    assert.equal(serialized.includes('HEADER_SECRET'), false);
    assert.equal(serialized.includes('ENV_SECRET'), false);
    assert.equal(serialized.includes('HIDE'), false);
    assert.equal(serialized.includes('skill-creator'), false);
    assert.equal(serialized.includes('figma-inner'), false);
    assert.equal(serialized.includes('backup-ignored'), false);

    // Direct parser smoke check for inline table syntax
    const inlineParsed = parseCodexMcpServersToml(
      '[mcp_servers]\nquick = { command = "uvx", enabled = true }\n',
      tomlPath,
      tmpHome
    );
    assert.equal(inlineParsed.length, 1);
    assert.equal(inlineParsed[0].name, 'quick');
    assert.equal(inlineParsed[0].target, 'uvx');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('scanCliGlobalCapabilities scans pi skills, extensions/packages, shared skills, and mcp.json', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-cap-pi-'));
  try {
    writeFileEnsure(
      path.join(tmpHome, '.pi', 'agent', 'skills', 'pi-standalone.md'),
      '---\nname: pi-standalone\ndescription: Standalone Pi skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.agents', 'skills', 'travel-import', 'SKILL.md'),
      '---\nname: travel-import\ndescription: Travel skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, 'extra-skills', 'custom-extra', 'SKILL.md'),
      '---\nname: custom-extra\ndescription: Extra configured skill\n---\n'
    );
    writeFileEnsure(
      path.join(tmpHome, '.pi', 'agent', 'extensions', 'my-ext.ts'),
      'export default function() {}'
    );
    writeFileEnsure(
      path.join(tmpHome, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        skills: ['~/extra-skills', '!**/ignored/**'],
        packages: ['npm:@example/pi-tools'],
      })
    );
    writeFileEnsure(
      path.join(tmpHome, '.pi', 'agent', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'chrome-devtools': {
            command: 'C:\\Program Files\\nodejs\\node.exe',
            args: ['--secret=PI_SECRET'],
            description: 'Browser inspection',
          },
          disabled_srv: {
            url: 'https://api.example.com/mcp?token=NOPE',
            enabled: false,
          },
        },
      })
    );

    const cap = scanCliGlobalCapabilities('pi', { homeDir: tmpHome });
    assert.deepEqual(
      cap.skills.map((s) => `${s.source}:${s.name}`),
      ['user:pi-standalone', 'shared:travel-import', 'config:custom-extra']
    );
    assert.deepEqual(
      cap.plugins.map((p) => `${p.source}:${p.name}`),
      ['user:@example/pi-tools', 'extension:my-ext']
    );
    assert.equal(cap.mcps.length, 2);
    assert.equal(cap.mcps[0].name, 'chrome-devtools');
    assert.equal(cap.mcps[0].enabled, true);
    assert.equal(cap.mcps[0].description, 'Browser inspection');
    assert.equal(cap.mcps[1].name, 'disabled_srv');
    assert.equal(cap.mcps[1].enabled, false);
    assert.equal(cap.mcps[1].target, 'https://api.example.com/mcp');
    assert.ok(cap.locations.some((l) => l.path === '~/extra-skills' && l.exists));

    const serialized = JSON.stringify(cap);
    assert.equal(serialized.includes('PI_SECRET'), false);
    assert.equal(serialized.includes('NOPE'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('scanCliGlobalCapabilities scans claude skills, installed_plugins.json, and ~/.claude.json MCPs safely', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codeup-cap-claude-'));
  try {
    writeFileEnsure(
      path.join(tmpHome, '.claude', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Custom Claude review skill\n---\n# body'
    );
    writeFileEnsure(
      path.join(tmpHome, '.agents', 'skills', 'shared-lint', 'SKILL.md'),
      '---\nname: shared-lint\ndescription: Shared skill\n---\n# body'
    );
    writeFileEnsure(
      path.join(tmpHome, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'frontend-design@official': [
            { installPath: path.join(tmpHome, '.claude', 'plugins', 'cache', 'frontend-design'), version: '1.2.0' },
          ],
        },
      })
    );
    writeFileEnsure(
      path.join(tmpHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          postgres: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-postgres', 'postgres://user:CLAUDE_DB_SECRET@localhost/db'],
          },
          remote_docs: {
            url: 'https://docs.example.com/mcp?api_key=CLAUDE_API_SECRET',
          },
        },
      })
    );

    const cap = scanCliGlobalCapabilities('claude', { homeDir: tmpHome });
    assert.deepEqual(
      cap.skills.map((s) => `${s.source}:${s.name}`),
      ['user:code-review', 'shared:shared-lint']
    );
    assert.deepEqual(
      cap.plugins.map((p) => `${p.name}:${p.version}`),
      ['frontend-design:1.2.0']
    );
    assert.deepEqual(
      cap.mcps.map((m) => `${m.name}:${m.transport}`),
      ['postgres:stdio', 'remote_docs:http']
    );
    assert.ok(
      cap.locations.some((l) => l.path === '~/.claude.json' && l.exists === true),
      'existing ~/.claude.json file must report exists=true'
    );
    assert.ok(
      cap.locations.some((l) => l.path === '~/.claude/settings.json' && l.exists === false),
      'absent settings.json file must report exists=false'
    );
    const serialized = JSON.stringify(cap);
    assert.equal(serialized.includes('CLAUDE_DB_SECRET'), false);
    assert.equal(serialized.includes('CLAUDE_API_SECRET'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('extractUnemittedAgyResultResponse deduplicates single/multi-step concatenated agy result.response accurately', () => {
  assert.equal(extractUnemittedAgyResultResponse('   ', ['a']), '');
  assert.equal(extractUnemittedAgyResultResponse('直接结果\n', []), '直接结果');

  const msg1 = '已移除 engineRunId 的类型定义，正在运行全量单元测试。';
  const msg2 = '单元测试（114 / 114）均已通过，正在完成浏览器实测。';
  const msg3 = '已同步移除 engineRunId（全仓 0 残留）：\n- system-log.ts\n- log-display.ts';

  // Single-step exact match (including CRLF/whitespace normalization)
  assert.equal(extractUnemittedAgyResultResponse(`${msg3.replace(/\n/g, '\r\n')}\r\n`, [msg3]), '');

  // Multi-step zero-separator concatenation (exact real-world agy CLI behavior)
  assert.equal(extractUnemittedAgyResultResponse(`${msg1}${msg2}${msg3}`, [msg1, msg2, msg3]), '');

  // Multi-step newline-separated concatenation
  assert.equal(extractUnemittedAgyResultResponse(`${msg1}\n\n${msg2}\n${msg3}`, [msg1, msg2, msg3]), '');

  // Contiguous suffix concatenation (e.g. msg2 + msg3)
  assert.equal(extractUnemittedAgyResultResponse(`${msg2}${msg3}`, [msg1, msg2, msg3]), '');

  // Un-emitted trailing reply appended after already-emitted progress steps
  assert.equal(extractUnemittedAgyResultResponse(`${msg1}${msg2}${msg3}`, [msg1, msg2]), msg3);
  assert.equal(extractUnemittedAgyResultResponse(`${msg1}\n${msg2}\n\n${msg3}`, [msg1, msg2]), msg3);

  // Completely independent fallback summary
  assert.equal(extractUnemittedAgyResultResponse('全新兜底结论', [msg1]), '全新兜底结论');

  // Short trailing emitted step must NOT chop an unrelated new result sentence
  assert.equal(
    extractUnemittedAgyResultResponse('OK, here is the final report', ['步骤一', 'OK']),
    'OK, here is the final report'
  );
});

test('createAgyStreamProcessor avoids duplicate final reply card and preserves clean summary across multi-step turns', () => {
  const events = [];
  const summaries = [];
  const deltas = [];
  const sessions = [];

  const runProcessor = (lines) => {
    events.length = 0;
    summaries.length = 0;
    deltas.length = 0;
    sessions.length = 0;
    const proc = createAgyStreamProcessor({
      startedAt: Date.now() - 1000,
      concreteModel: 'gemini-4-neon-xhigh',
      effectiveEffort: 'xhigh',
      onSessionId: (sid) => sessions.push(sid),
      onEvent: (ev) => events.push(ev),
      onStreamDelta: (d) => deltas.push(d),
      onSummary: (s) => summaries.push(s),
    });
    for (const line of lines) {
      proc.handleLine(typeof line === 'string' ? line : JSON.stringify(line));
    }
    return proc.getState();
  };

  // 1. Multi-step turn with concatenated result.response -> emits 3 replies (NOT 4), clean lastSummary = msg3
  const m1 = '已移除 engineRunId，正在运行测试。';
  const m2 = '单元测试通过，正在浏览器实测。';
  const m3 = '已同步移除 engineRunId：\n- 完成验证';
  const state1 = runProcessor([
    { event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-neon-xhigh' } },
    { event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', state: 'ACTIVE', text_delta: m1 } },
    { event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', state: 'DONE' } },
    // Duplicate DONE for step 5 must be ignored
    { event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', state: 'DONE', text_delta: m1 } },
    { event: 'step_update', step_update: { step_index: 8, step_type: 'agent_response', state: 'ACTIVE', text_delta: m2 } },
    { event: 'step_update', step_update: { step_index: 8, step_type: 'agent_response', state: 'DONE' } },
    { event: 'step_update', step_update: { step_index: 12, step_type: 'agent_response', state: 'ACTIVE', text_delta: m3 } },
    { event: 'step_update', step_update: { step_index: 12, step_type: 'agent_response', state: 'DONE' } },
    { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: `${m1}${m2}${m3}` } },
  ]);
  const msgEvents1 = events.filter((e) => e.kind === 'message');
  assert.deepEqual(
    msgEvents1.map((e) => e.content),
    [m1, m2, m3]
  );
  assert.equal(state1.lastSummary, m3);
  assert.equal(summaries[summaries.length - 1], m3);

  // 2. Unfinished streaming step (missing DONE) + concatenated result.response -> emits ONLY un-emitted tail & closes delta
  const state2 = runProcessor([
    { event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'ACTIVE', text_delta: m1 } },
    { event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE' } },
    { event: 'step_update', step_update: { step_index: 4, step_type: 'agent_response', state: 'ACTIVE', text_delta: m3 } },
    { event: 'result', result: { status: 'SUCCESS', response: `${m1}${m3}` } },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'message').map((e) => e.content),
    [m1, m3]
  );
  assert.equal(state2.lastSummary, m3);
  assert.ok(
    deltas.some((d) => d.stepKey === 'agy-4' && d.done === true),
    'dangling stream delta must be closed on result'
  );

  // 3. Unfinished streaming step + empty result.response -> flushes buffered step once
  const state3 = runProcessor([
    { event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', state: 'ACTIVE', text_delta: m3 } },
    { event: 'result', result: { status: 'SUCCESS', response: '' } },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'message').map((e) => e.content),
    [m3]
  );
  assert.equal(state3.lastSummary, m3);

  // 4. Result-only turn (no step_update) -> emits result.response once
  const state4 = runProcessor([
    { event: 'result', result: { status: 'SUCCESS', response: m3 } },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'message').map((e) => e.content),
    [m3]
  );
  assert.equal(state4.lastSummary, m3);

  // 5. Failed result with unfinished ACTIVE delta + empty response MUST NOT promote partial text to message or summary
  const state5 = runProcessor([
    { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: m1 } },
    { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE' } },
    { event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', state: 'ACTIVE', text_delta: '最终验证结果为' } },
    { event: 'result', result: { status: 'ERROR', error: 'model stream aborted', response: '' } },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'message').map((e) => e.content),
    [m1],
    'unfinished partial delta must NOT be emitted as a formal reply on failed result'
  );
  assert.equal(state5.lastSummary, m1, 'previous completed summary must be preserved on failed result');
  assert.equal(summaries[summaries.length - 1], m1);
  assert.equal(state5.terminalError, 'model stream aborted');
  assert.ok(
    deltas.some((d) => d.stepKey === 'agy-3' && d.done === true),
    'unfinished stream delta must still be closed on failed result'
  );

  // 6. Failed result carrying response text MUST NOT emit assistant reply or overwrite valid summary
  const state6 = runProcessor([
    { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: m1 } },
    { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE' } },
    { event: 'result', result: { status: 'FAILED', error: '', response: '部分中断内容' } },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'message').map((e) => e.content),
    [m1]
  );
  assert.equal(state6.lastSummary, m1);
  assert.equal(state6.terminalError, '部分中断内容');
  assert.ok(events.some((e) => e.kind === 'error' && e.content === '部分中断内容'));

  // 7. First DONE carrying final text_delta emits complete message once, and out-of-order pending steps flush in step_index order
  const state7 = runProcessor([
    { event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'ACTIVE', text_delta: '前半段' } },
    { event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: '后半段' } },
    { event: 'step_update', step_update: { step_index: 9, step_type: 'agent_response', state: 'ACTIVE', text_delta: '步骤9' } },
    { event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', state: 'ACTIVE', text_delta: '步骤5' } },
    { event: 'result', result: { status: 'SUCCESS', response: '' } },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'message').map((e) => e.content),
    ['前半段后半段', '步骤5', '步骤9']
  );
  assert.equal(state7.lastSummary, '步骤9');
});
