#!/usr/bin/env node
/**
 * Cross-platform multi-model Codex delegation harness for pstack.
 *
 * Replaces fragile bash-only wrappers on Windows/macOS with strict preset routing:
 * - Primary heavy executor & reviewer: gpt-6.2-astra
 * - Tiered execution / rules / scripts / low-effort multimodal: gpt-6.2-sol
 * - Visual understanding / computer-use alternative: gpt-6.1-terra
 * - Retired: gpt-6-luna (rejected unless explicitly allowed)
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MODEL_PRESETS = Object.freeze({
  astra: Object.freeze({
    model: 'gpt-6.2-astra',
    effort: 'high',
    role: 'Primary heavy executor and deep read-only reviewer',
  }),
  sol: Object.freeze({
    model: 'gpt-6.2-sol',
    effort: 'high',
    role: 'Tiered standard executor for scoped code, rule packs, tests, and scripts',
  }),
  multimodal: Object.freeze({
    model: 'gpt-6.2-sol',
    effort: 'low',
    role: 'Low-cost multimodal / visual batch benchmarking',
  }),
  terra: Object.freeze({
    model: 'gpt-6.1-terra',
    effort: 'medium',
    role: 'Dedicated visual understanding / computer-use option',
  }),
});

export const RETIRED_MODELS = new Set(['gpt-6-luna']);
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

export const ANTI_DEFENSIVE_CODING_PREAMBLE = `## Delegation Engineering Contract (Mandatory)
1. **No speculative defensive coding**: Do NOT invent speculative fallback branches, silent error swallowing, or unused compatibility shims. Keep failure modes crisp and observable.
2. **Subtract before adding**: When replacing legacy code or paths, migrate all callers cleanly and delete dead code rather than preserving transitional wrappers with zero production callers.
3. **Neon review handoff**: Gemini 4 Neon reviews every diff directly and fixes minor style/defensive issues without ping-pong. Therefore, explicitly list at the end of your report:
   - Exact files modified/deleted and net scope summary
   - Every new conditional branch, fallback, or behavioral assumption introduced
   - Exact verification commands run and their real observed output.
`;

export function resolveModelConfig({
  preset = 'astra',
  model,
  effort,
  allowRetired = false,
} = {}) {
  const presetEntry = Object.hasOwn(MODEL_PRESETS, preset) ? MODEL_PRESETS[preset] : null;
  if (!presetEntry && !model) {
    throw new Error(
      `Unknown preset "${preset}". Available presets: ${Object.keys(MODEL_PRESETS).join(', ')}.`,
    );
  }
  const resolvedModel = model?.trim() || presetEntry.model;
  const resolvedEffort = effort?.trim() || presetEntry?.effort || 'high';
  if (!allowRetired && RETIRED_MODELS.has(resolvedModel)) {
    throw new Error(
      `Model "${resolvedModel}" is retired from formal execution/review seats. Use preset astra/sol/multimodal/terra (or pass --allow-retired explicitly).`,
    );
  }
  if (!VALID_EFFORTS.has(resolvedEffort)) {
    throw new Error(
      `Invalid reasoning effort "${resolvedEffort}". Expected one of: ${[...VALID_EFFORTS].join(', ')}.`,
    );
  }
  return {
    preset: model ? `${preset}(override)` : preset,
    model: resolvedModel,
    effort: resolvedEffort,
  };
}

function parseNpmCmdJsTarget(cmdPath) {
  try {
    const text = readFileSync(cmdPath, 'utf8');
    const match = text.match(/"%dp0%\\([^"]+\.(?:m?js|cjs))"/i);
    if (!match) return null;
    const candidate = resolve(dirname(cmdPath), match[1].replace(/\\/g, '/'));
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function resolveCodexCommand({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const explicit = env.PSTACK_CODEX_BIN?.trim() || env.CODEX_BIN?.trim();
  if (explicit) {
    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(explicit)) {
      const targetJs = parseNpmCmdJsTarget(explicit);
      if (targetJs) return { command: execPath, prefixArgs: [targetJs] };
    }
    return { command: explicit, prefixArgs: [] };
  }
  const pathEntries = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const candidates = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  for (const dir of pathEntries) {
    for (const name of candidates) {
      const fullPath = join(dir, name);
      if (!existsSync(fullPath)) continue;
      try {
        if (!statSync(fullPath).isFile()) continue;
      } catch {
        continue;
      }
      if (platform === 'win32' && /\.cmd$/i.test(fullPath)) {
        const targetJs = parseNpmCmdJsTarget(fullPath);
        if (targetJs) return { command: execPath, prefixArgs: [targetJs] };
      }
      return { command: fullPath, prefixArgs: [] };
    }
  }
  return { command: 'codex', prefixArgs: [] };
}

export function buildCodexEnv(baseEnv = process.env) {
  const current = baseEnv.NO_PROXY ?? baseEnv.no_proxy ?? '';
  const items = current
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost']) {
    if (!items.includes(host)) items.unshift(host);
  }
  const merged = items.join(',');
  return {
    ...baseEnv,
    NO_PROXY: merged,
    no_proxy: merged,
  };
}

export function extractSessionId(transcript) {
  if (!transcript) return null;
  const patterns = [
    /session id:\s*([0-9a-f-]{8,})/i,
    /thread_id["']?\s*[:=]\s*["']?([0-9a-f-]{8,})/i,
    /conversation id:\s*([0-9a-f-]{8,})/i,
  ];
  for (const pattern of patterns) {
    const match = transcript.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

export function buildExecArgs({
  command,
  cwd,
  sandbox = 'workspace-write',
  model,
  effort,
  lastMessageFile,
  sessionId,
  images = [],
  addDirs = [],
  ephemeral = false,
  skipGitRepoCheck = true,
} = {}) {
  if (!['run', 'review', 'resume'].includes(command)) {
    throw new Error(`Unsupported command: ${command}`);
  }
  if (!VALID_SANDBOXES.has(sandbox)) {
    throw new Error(`Invalid sandbox "${sandbox}".`);
  }
  if (command === 'resume') {
    if (!sessionId) throw new Error('resume requires sessionId');
    const args = ['exec', 'resume'];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    if (skipGitRepoCheck) args.push('--skip-git-repo-check');
    if (ephemeral) args.push('--ephemeral');
    if (lastMessageFile) args.push('-o', lastMessageFile);
    for (const imagePath of images) args.push('--image', imagePath);
    args.push(sessionId, '-');
    return args;
  }

  const effectiveSandbox = command === 'review' ? 'read-only' : sandbox;
  const args = ['exec', '--color', 'never'];
  if (skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (ephemeral) args.push('--ephemeral');
  args.push('-s', effectiveSandbox);
  if (cwd) args.push('-C', cwd);
  for (const dir of addDirs) args.push('--add-dir', dir);
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  if (lastMessageFile) args.push('-o', lastMessageFile);
  for (const imagePath of images) args.push('--image', imagePath);
  args.push('-');
  return args;
}

function runShellGate(gateCommand, cwd, env) {
  const result = spawnSync(gateCommand, {
    cwd,
    env,
    shell: true,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runProcess(command, args, { cwd, env, stdinText, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 2000).unref();
        }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      rejectPromise(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        resolvePromise({ code: 124, stdout, stderr: `${stderr}\n[codex-delegate timed out after ${timeoutMs}ms]` });
        return;
      }
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });

    child.stdin.end(stdinText, 'utf8');
  });
}

export async function executeDelegation({
  command,
  cwd = process.cwd(),
  preset = 'astra',
  model,
  effort,
  sandbox = 'workspace-write',
  brief,
  briefFile,
  gate,
  outFile,
  lastMessageFile,
  sidFile,
  sid,
  images = [],
  addDirs = [],
  includePreamble = command === 'run',
  allowRetired = false,
  ephemeral = false,
  dryRun = false,
  timeoutMs = 1_800_000,
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const resolvedCwd = resolve(cwd);
  const resolvedModel = resolveModelConfig({ preset, model, effort, allowRetired });
  const effectiveEnv = buildCodexEnv(env);

  if (command === 'review' && gate) {
    const gateResult = runShellGate(gate, resolvedCwd, effectiveEnv);
    if (gateResult.code !== 0) {
      return {
        ok: false,
        stage: 'pre_review_gate',
        code: gateResult.code,
        gateStdout: gateResult.stdout,
        gateStderr: gateResult.stderr,
        ...resolvedModel,
      };
    }
  }

  let rawPrompt = brief ?? '';
  if (briefFile) {
    rawPrompt = readFileSync(resolve(briefFile), 'utf8');
  }
  if (!rawPrompt.trim()) {
    throw new Error('Delegation prompt is empty. Provide --brief <file> or stdin.');
  }
  const prompt = includePreamble
    ? `${ANTI_DEFENSIVE_CODING_PREAMBLE}\n${rawPrompt}`
    : rawPrompt;

  const resolvedImages = images.map((p) => (isAbsolute(p) ? p : resolve(resolvedCwd, p)));
  for (const imagePath of resolvedImages) {
    if (!existsSync(imagePath)) throw new Error(`Image file not found: ${imagePath}`);
  }

  let sessionId = sid?.trim() || null;
  if (command === 'resume' && !sessionId && sidFile) {
    const resolvedSidPath = resolve(sidFile);
    if (!existsSync(resolvedSidPath)) throw new Error(`Session id file not found: ${resolvedSidPath}`);
    sessionId = readFileSync(resolvedSidPath, 'utf8').trim();
  }

  const scratch = mkdtempSync(join(tmpdir(), 'pstack-codex-delegate-'));
  const resolvedLastMessage = lastMessageFile ? resolve(lastMessageFile) : join(scratch, 'last-message.md');
  const resolvedOut = outFile ? resolve(outFile) : null;
  const resolvedSidFile = sidFile
    ? resolve(sidFile)
    : lastMessageFile
      ? `${resolve(lastMessageFile)}.sid`
      : null;

  try {
    mkdirSync(dirname(resolvedLastMessage), { recursive: true });
    if (resolvedOut) mkdirSync(dirname(resolvedOut), { recursive: true });
    if (resolvedSidFile) mkdirSync(dirname(resolvedSidFile), { recursive: true });

    const codex = resolveCodexCommand({ env: effectiveEnv, platform, execPath });
    const execArgs = buildExecArgs({
      command,
      cwd: resolvedCwd,
      sandbox,
      model: resolvedModel.model,
      effort: resolvedModel.effort,
      lastMessageFile: resolvedLastMessage,
      sessionId,
      images: resolvedImages,
      addDirs: addDirs.map((d) => resolve(d)),
      ephemeral,
    });

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        command,
        cwd: resolvedCwd,
        ...resolvedModel,
        sandbox: command === 'review' ? 'read-only' : sandbox,
        executable: codex.command,
        args: [...codex.prefixArgs, ...execArgs],
        promptChars: prompt.length,
        lastMessageFile: lastMessageFile ? resolvedLastMessage : null,
        outFile: resolvedOut,
        sidFile: resolvedSidFile,
      };
    }

    const result = await runProcess(codex.command, [...codex.prefixArgs, ...execArgs], {
      cwd: resolvedCwd,
      env: effectiveEnv,
      stdinText: prompt,
      timeoutMs,
    });

    const transcript = [result.stdout, result.stderr].filter(Boolean).join('\n');
    if (resolvedOut) writeFileSync(resolvedOut, transcript, 'utf8');
    const capturedSid = extractSessionId(transcript) ?? sessionId;
    if (capturedSid && resolvedSidFile) {
      writeFileSync(resolvedSidFile, `${capturedSid}\n`, 'utf8');
    }
    const lastMessage = existsSync(resolvedLastMessage)
      ? readFileSync(resolvedLastMessage, 'utf8')
      : '';

    let postGateResult = null;
    if (result.code === 0 && command === 'run' && gate) {
      postGateResult = runShellGate(gate, resolvedCwd, effectiveEnv);
    }

    const exitCode = result.code !== 0
      ? result.code
      : (postGateResult ? postGateResult.code : 0);

    return {
      ok: exitCode === 0,
      stage: result.code !== 0 ? 'codex' : postGateResult && postGateResult.code !== 0 ? 'post_run_gate' : 'complete',
      code: exitCode,
      command,
      cwd: resolvedCwd,
      ...resolvedModel,
      sessionId: capturedSid,
      lastMessage,
      lastMessageFile: lastMessageFile ? resolvedLastMessage : null,
      outFile: resolvedOut,
      sidFile: resolvedSidFile,
      ...(postGateResult ? { gateStdout: postGateResult.stdout, gateStderr: postGateResult.stderr } : {}),
      stderrTail: result.stderr.slice(-1500),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const USAGE = `pstack Cross-Platform Codex Delegation Harness

Usage:
  node scripts/codex-delegate.mjs presets
  node scripts/codex-delegate.mjs run [--cwd <dir>] [--preset astra|sol|multimodal|terra] [--model <slug>] [--effort low|medium|high|xhigh] [--sandbox workspace-write|read-only] --brief <file|-> [--out <log>] [--last-message <md>] [--sid-file <sid>] [--gate <cmd>] [--image <png>]... [--add-dir <dir>]... [--no-preamble] [--dry-run]
  node scripts/codex-delegate.mjs review [--cwd <dir>] [--preset astra|sol] [--model <slug>] [--effort low|medium|high|xhigh] --brief <file|-> [--gate <pre-review-cmd>] [--out <log>] [--last-message <md>] [--sid-file <sid>] [--dry-run]
  node scripts/codex-delegate.mjs resume [--cwd <dir>] (--sid <id> | --sid-file <file>) [--preset astra|sol|multimodal|terra] [--model <slug>] [--effort <level>] --brief <file|-> [--out <log>] [--last-message <md>] [--dry-run]
`;

function parseCli(argv) {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    return { subcommand: 'help' };
  }
  const flags = { images: [], addDirs: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--image') flags.images.push(rest[++i]);
    else if (token === '--add-dir') flags.addDirs.push(rest[++i]);
    else if (token === '--no-preamble') flags.includePreamble = false;
    else if (token === '--dry-run') flags.dryRun = true;
    else if (token === '--ephemeral') flags.ephemeral = true;
    else if (token === '--allow-retired') flags.allowRetired = true;
    else if (token.startsWith('--')) {
      const key = token.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      flags[key] = rest[++i];
    } else {
      throw new Error(`Unexpected argument: ${token}`);
    }
  }
  return { subcommand, flags };
}

async function main() {
  const { subcommand, flags } = parseCli(process.argv.slice(2));
  if (subcommand === 'help') {
    console.log(USAGE);
    return;
  }
  if (subcommand === 'presets') {
    console.log(
      JSON.stringify(
        {
          presets: MODEL_PRESETS,
          retired: [...RETIRED_MODELS],
          policy: {
            mandatoryDiffReviewer: 'gemini-4-neon',
            noPingPongRule: 'Neon inspects returned diff and fixes defensive/minor issues directly.',
          },
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!['run', 'review', 'resume'].includes(subcommand)) {
    throw new Error(`Unknown command "${subcommand}". Run with --help for usage.`);
  }

  let brief = null;
  let briefFile = flags.brief;
  if (!briefFile || briefFile === '-') {
    briefFile = undefined;
    brief = readFileSync(0, 'utf8');
  }

  const outcome = await executeDelegation({
    command: subcommand,
    cwd: flags.cwd,
    preset: flags.preset ?? 'astra',
    model: flags.model,
    effort: flags.effort,
    sandbox: flags.sandbox ?? (subcommand === 'review' ? 'read-only' : 'workspace-write'),
    brief,
    briefFile,
    gate: flags.gate,
    outFile: flags.out,
    lastMessageFile: flags.lastMessage,
    sidFile: flags.sidFile,
    sid: flags.sid,
    images: flags.images,
    addDirs: flags.addDirs,
    includePreamble: flags.includePreamble ?? (subcommand === 'run'),
    allowRetired: Boolean(flags.allowRetired),
    ephemeral: Boolean(flags.ephemeral),
    dryRun: Boolean(flags.dryRun),
    timeoutMs: flags.timeoutMs ? Number(flags.timeoutMs) : 1_800_000,
  });

  console.log(JSON.stringify(outcome, null, 2));
  if (!outcome.ok) process.exitCode = outcome.code || 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
