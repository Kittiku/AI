import path from 'node:path';
import { createInterface } from 'node:readline';
import { claudeToolProgress } from './chatProgress.js';

export function createClaudeProcessRunner(processes, binary, env) {
  return function runClaudeCode(args, { cwd, input = '', signal, streamChat = false, projectCwd, onProgress }) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = processes.spawn(binary, args, {
        cwd, env, ...(streamChat ? {} : { signal }), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let result;
      let lines;
      const abort = () => stopClaudeChat(processes, child);
      if (streamChat) {
        lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('error', reject);
        lines.on('line', line => {
          if (signal.aborted) return;
          let event;
          try { event = JSON.parse(line); } catch {
            stdout = (stdout + line + '\n').slice(-2000);
            return;
          }
          if (event?.type === 'result') result = event;
          if (onProgress && projectCwd) {
            for (const progress of claudeToolProgress(event, projectCwd)) {
              if (signal.aborted) break;
              try { onProgress(progress); } catch {}
            }
          }
        });
      } else {
        child.stdout.on('data', chunk => { stdout += chunk; });
      }
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
      child.on('error', error => reject(error.code === 'ENOENT'
        ? Error('ไม่พบคำสั่ง claude ติดตั้ง Claude Code หรือตั้งค่า RELAY_CLAUDE_CODE_BIN') : error));
      child.stdin.on('error', () => {});
      child.once('close', code => {
        lines?.close();
        signal.removeEventListener('abort', abort);
        if (signal.aborted) reject(signal.reason);
        else resolve({ code, stdout, stderr, result });
      });
      if (streamChat) {
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }
      child.stdin.end(input);
    });
  };
}

function stopClaudeChat(processes, child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const kill = () => child.kill('SIGKILL');
  // On Windows cross-spawn runs .cmd launchers through cmd.exe. Stop the CLI behind the launcher too.
  if (process.platform === 'win32' && child.pid && path.win32.basename(child.spawnfile || '').toLowerCase() === 'cmd.exe') {
    const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const killer = processes.spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    killer.once('error', kill);
    killer.once('close', code => { if (code !== 0) kill(); });
  } else {
    kill();
  }
}
