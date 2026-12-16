import spawn from 'cross-spawn';
import { spawn as spawnShell } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isLink } from './merge.js';
import { addEvent, beginStage, finishStage, setStage } from './runtime.js';

const checkOutputLimit = 6_000;
const failureDetailsLimit = 4_000;
const failureNameLimit = 300;
const failureErrorLimit = 1_200;

function collectCheckOutput(child, label) {
  let output = '';
  const failedTests = [];
  let detailsLength = 2; // The brackets in the serialized failedTests array.

  // Track lines per stream so a partial stderr line cannot split a TAP record on stdout.
  const flush = [child.stdout, child.stderr].map(stream => {
    let pending = '';
    let failure;
    let diagnostic = false;
    let blockIndent = null;

    function recordFailure() {
      if (failure) {
        const length = JSON.stringify(failure).length + Number(failedTests.length > 0);
        if (detailsLength + length <= failureDetailsLimit) {
          failedTests.push(failure);
          detailsLength += length;
        }
      }
      failure = null;
      diagnostic = false;
      blockIndent = null;
    }

    function readLine(rawLine) {
      const plain = stripVTControlCharacters(rawLine);
      const line = plain.trim();
      const indent = plain.length - plain.trimStart().length;
      if (blockIndent !== null) {
        if (!line || indent > blockIndent) {
          const separator = failure.error ? '\n' : '';
          failure.error = (failure.error + separator + line).slice(0, failureErrorLimit);
          return;
        }
        blockIndent = null;
      }
      if (/^(?:not )?ok(?:\s|$)|^1\.\.\d+\b/.test(line)) {
        recordFailure();
        if (!/^not ok(?:\s|$)/.test(line) || /\s+#\s*(?:TODO|SKIP)\b/i.test(line)) return;
        const name = line.replace(/^not ok(?:\s+\d+(?=\s|$))?(?:\s+-(?=\s|$))?\s*/, '') || line;
        failure = { name: name.slice(0, failureNameLimit), error: '' };
        return;
      }
      if (!failure) return;
      if (line === '---') { diagnostic = true; return; }
      if (line === '...') { recordFailure(); return; }
      if (!diagnostic) return;

      const message = /^(?:error|message):\s*(.*)$/.exec(line);
      if (!message || failure.error) return;
      const value = message[1];
      if (/^[|>][+-]?$/.test(value)) blockIndent = indent;
      else if (value.startsWith("'") && value.endsWith("'")) {
        failure.error = value.slice(1, -1).replaceAll("''", "'").slice(0, failureErrorLimit);
      } else {
        let error = value;
        if (value.startsWith('"') && value.endsWith('"')) {
          try { error = JSON.parse(value); } catch {}
        }
        failure.error = error.slice(0, failureErrorLimit);
      }
    }

    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      output = (output + chunk).slice(-checkOutputLimit);
      let start = 0;
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
        // A check can print arbitrarily long lines. Retain just enough to read the TAP fields.
        pending += chunk.slice(start, Math.min(end, start + checkOutputLimit - pending.length));
        readLine(pending);
        pending = '';
        start = end + 1;
      }
      pending += chunk.slice(start, start + checkOutputLimit - pending.length);
    });

    return () => {
      if (pending) readLine(pending);
      pending = '';
      recordFailure();
    };
  });

  return (code, error) => {
    flush.forEach(finish => finish());
    return { label, code: code ?? -1,
      output: error ? (output + '\n' + error.message).slice(-checkOutputLimit) : output,
      ...(failedTests.length && { failedTests: failedTests.slice() }) };
  };
}

async function npm(cwd, args, signal) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|ANTHROPIC_API_KEY|CODEX_THREAD_ID)$/i.test(key)));
    const child = spawn('npm', args, { cwd, env, signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]), windowsHide: true });
    const result = collectCheckOutput(child, 'npm ' + args.join(' '));
    child.on('error', reject);
    child.on('close', code => resolve(result(code)));
  });
}

async function verify(job, cwd, signal) {
  if (!job.runChecks) {
    finishStage(job, 'checks', 'skipped', { round: job.round || 0, startedAt: null });
    return [];
  }
  beginStage(job, 'checks', 'run_check', job.branch, job.round || 0);
  setStage(job, 'checks', { status: 'running', startedAt: Date.now(), endedAt: null, round: job.round || 0 });
  const results = await runChecks(job, cwd, signal);
  signal.throwIfAborted();
  // A null code means no check was available to run.
  const nothingRan = results.every(result => result.code === null);
  const status = nothingRan ? 'skipped' : failedChecks(results).length ? 'warning' : 'done';
  setStage(job, 'checks', { status, note: nothingRan ? 'ไม่มีคำสั่งทดสอบ ตั้งได้ในหน้าโปรเจกต์' : '', endedAt: Date.now() });
  finishStage(job, 'checks', status);
  return results;
}

async function runChecks(job, cwd, signal) {
  if (job.checkCommands?.length) return runCommands(job, cwd, signal);
  let manifest = readCheckManifest(cwd);
  let steps = ['test', 'build'].filter(name => manifest?.scripts?.[name]);
  let prefix = [];
  if (!steps.length) {
    // Relay's package lives under relay/ in a checkout of this repository.
    const nested = readCheckManifest(path.join(cwd, 'relay'));
    if (nested?.scripts?.build) {
      manifest = nested;
      steps = ['build'];
      prefix = ['--prefix', 'relay'];
    }
  }
  if (!manifest) return [{ label: 'package.json', code: null, output: 'ไม่พบ package.json สำหรับทดสอบ และโปรเจกต์นี้ยังไม่ได้ตั้งคำสั่งทดสอบ' }];
  if (!steps.length) return [{ label: 'npm', code: null, output: 'ไม่พบสคริปต์ test หรือ build' }];
  const results = [];
  const linkedModules = isLink(path.join(cwd, ...(prefix.length ? [prefix[1]] : []), 'node_modules'));
  // A linked node_modules is the user's own folder: never reinstall into it (npm ci would empty it).
  if (linkedModules) addEvent(job, 'ทดสอบ', 'ใช้ node_modules จากโปรเจกต์ ไม่ต้องติดตั้งใหม่');
  else if (Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).length) {
    addEvent(job, 'ทดสอบ', 'เตรียม dependencies จาก lockfile');
    const install = await npm(cwd, [...prefix, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], signal);
    if (install.code !== 0) return [install];
  }
  for (const step of steps) {
    signal.throwIfAborted();
    const args = [...prefix, 'run', step];
    addEvent(job, 'ทดสอบ', 'npm ' + args.join(' '));
    results.push(await npm(cwd, args, signal));
  }
  return results;
}

function readCheckManifest(cwd) {
  try { return JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')); }
  catch { return null; }
}

// Test commands the user set on the project, run through the system shell in the job's worktree.
async function runCommands(job, cwd, signal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|ANTHROPIC_API_KEY|CODEX_THREAD_ID)$/i.test(key)));
  const results = [];
  for (const command of job.checkCommands) {
    signal.throwIfAborted();
    addEvent(job, 'ทดสอบ', command);
    results.push(await new Promise(resolve => {
      const child = spawnShell(command, { cwd, env, shell: true, windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]) });
      const result = collectCheckOutput(child, command);
      child.on('error', error => resolve(result(-1, error)));
      child.on('close', code => resolve(result(code)));
    }));
  }
  return results;
}

const failedChecks = checks => (checks || []).filter(result => result.code !== 0 && result.code !== null);

export { collectCheckOutput, failedChecks, npm, verify };
