import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTI_DEFENSIVE_CODING_PREAMBLE,
  MODEL_PRESETS,
  buildCodexEnv,
  buildExecArgs,
  executeDelegation,
  extractSessionId,
  resolveCodexCommand,
  resolveModelConfig,
} from './codex-delegate.mjs';

test('resolveModelConfig maps tier presets and blocks retired gpt-6-luna by default', () => {
  assert.deepEqual(resolveModelConfig({ preset: 'astra' }), {
    preset: 'astra',
    model: MODEL_PRESETS.astra.model,
    effort: 'high',
  });
  assert.deepEqual(resolveModelConfig({ preset: 'multimodal' }), {
    preset: 'multimodal',
    model: 'gpt-6.2-sol',
    effort: 'low',
  });
  assert.deepEqual(resolveModelConfig({ preset: 'terra' }), {
    preset: 'terra',
    model: 'gpt-6.1-terra',
    effort: 'medium',
  });
  assert.throws(() => resolveModelConfig({ model: 'gpt-6-luna' }), /retired/i);
  assert.equal(resolveModelConfig({ model: 'gpt-6-luna', allowRetired: true }).model, 'gpt-6-luna');
});

test('buildCodexEnv preserves local loopback bypasses for MagPie', () => {
  const env = buildCodexEnv({ NO_PROXY: 'corp.internal' });
  assert.ok(env.NO_PROXY.includes('127.0.0.1'));
  assert.ok(env.NO_PROXY.includes('localhost'));
  assert.ok(env.NO_PROXY.includes('corp.internal'));
  assert.equal(env.no_proxy, env.NO_PROXY);
});

test('resolveCodexCommand unwraps npm codex.cmd on Windows', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'delegate-cmd-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'node_modules', '@openai', 'codex', 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const targetJs = path.join(binDir, 'codex.js');
  await fs.writeFile(targetJs, '// mock\n');
  const cmdPath = path.join(dir, 'codex.cmd');
  await fs.writeFile(cmdPath, '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');

  const resolved = resolveCodexCommand({
    env: { PSTACK_CODEX_BIN: cmdPath },
    platform: 'win32',
    execPath: 'C:\\node\\node.exe',
  });
  assert.equal(resolved.command, 'C:\\node\\node.exe');
  assert.deepEqual(resolved.prefixArgs, [targetJs]);
});

test('buildExecArgs forces read-only for review and valid flags for resume', () => {
  const reviewArgs = buildExecArgs({
    command: 'review',
    cwd: '/tmp/wt',
    sandbox: 'workspace-write',
    model: 'gpt-6.2-astra',
    effort: 'high',
    lastMessageFile: '/tmp/out.md',
  });
  assert.equal(reviewArgs[reviewArgs.indexOf('-s') + 1], 'read-only');
  assert.equal(reviewArgs[reviewArgs.indexOf('-C') + 1], '/tmp/wt');
  assert.equal(reviewArgs.at(-1), '-');

  const resumeArgs = buildExecArgs({
    command: 'resume',
    model: 'gpt-6.2-sol',
    effort: 'medium',
    sessionId: '0195c0aa-1111-7222-8333-444455556666',
    lastMessageFile: '/tmp/resumed.md',
  });
  assert.equal(resumeArgs[0], 'exec');
  assert.equal(resumeArgs[1], 'resume');
  assert.ok(!resumeArgs.includes('-C'));
  assert.ok(!resumeArgs.includes('-s'));
  assert.equal(resumeArgs.at(-2), '0195c0aa-1111-7222-8333-444455556666');
  assert.equal(resumeArgs.at(-1), '-');
});

test('extractSessionId extracts codex session identifiers', () => {
  assert.equal(
    extractSessionId('OpenAI Codex\nsession id: 019ad9c5-c309-7252-bf8c-b4ae0fe75b1b\nmodel: gpt-6.2-astra'),
    '019ad9c5-c309-7252-bf8c-b4ae0fe75b1b',
  );
  assert.equal(extractSessionId('no session'), null);
});

test('executeDelegation pipes anti-defensive brief over stdin, writes .sid, and runs review gate', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'delegate-exec-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fakeCli = path.join(dir, 'fake-codex.mjs');
  const fakeCmd = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  await fs.writeFile(
    fakeCli,
    `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const stdin = readFileSync(0, 'utf8');
if (outFile) writeFileSync(outFile, 'ARGS=' + JSON.stringify(args) + '\\nPROMPT_OK=' + stdin.includes('TASK_BODY'), 'utf8');
console.log('session id: 0195aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee');
`,
  );
  if (process.platform === 'win32') {
    await fs.writeFile(fakeCmd, `"%dp0%\\fake-codex.mjs" %*\r\n`);
  }

  const briefPath = path.join(dir, 'brief.md');
  await fs.writeFile(briefPath, 'TASK_BODY: slim module', 'utf8');
  const lastMsg = path.join(dir, 'report.md');
  const sidFile = path.join(dir, 'report.sid');

  const dry = await executeDelegation({
    command: 'run',
    cwd: dir,
    preset: 'astra',
    briefFile: briefPath,
    dryRun: true,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.model, 'gpt-6.2-astra');
  assert.ok(dry.promptChars > ANTI_DEFENSIVE_CODING_PREAMBLE.length);

  if (process.platform === 'win32') {
    const runResult = await executeDelegation({
      command: 'run',
      cwd: dir,
      preset: 'astra',
      briefFile: briefPath,
      lastMessageFile: lastMsg,
      sidFile,
      env: { ...process.env, PSTACK_CODEX_BIN: fakeCmd },
    });
    assert.equal(runResult.ok, true);
    assert.equal(runResult.sessionId, '0195aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee');
    assert.equal((await fs.readFile(sidFile, 'utf8')).trim(), '0195aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee');
    assert.match(runResult.lastMessage, /PROMPT_OK=true/);

    const blockedReview = await executeDelegation({
      command: 'review',
      cwd: dir,
      preset: 'astra',
      briefFile: briefPath,
      gate: 'node -e "process.exit(3)"',
      env: { ...process.env, PSTACK_CODEX_BIN: fakeCmd },
    });
    assert.equal(blockedReview.ok, false);
    assert.equal(blockedReview.stage, 'pre_review_gate');
  }
});
