import { spawn } from 'node:child_process';

function terminateProcessTree(child, signal = 'SIGTERM', platform = process.platform) {
  if (!child?.pid) return;
  try {
    if (platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* process already exited */ }
  }
}

export function runBoundedLocalProcess(options) {
  return new Promise((resolve, reject) => {
    const maximumOutputBytes = options.maximumOutputBytes || 5_000_000;
    const child = (options.spawnImpl || spawn)(options.executable, options.args || [], {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let settled = false;
    let forceKillTimer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback(value);
    };
    const stop = (error) => {
      terminateProcessTree(child);
      forceKillTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 2_000);
      forceKillTimer.unref?.();
      finish(reject, error);
    };
    const timeout = setTimeout(() => {
      stop(new Error(`${options.executable} timed out after ${options.timeoutMs || 300_000}ms.`));
    }, options.timeoutMs || 300_000);
    const append = (target, chunk) => {
      if (settled) return target;
      outputBytes += chunk.length;
      if (outputBytes > maximumOutputBytes) {
        stop(new Error(`${options.executable} exceeded the ${maximumOutputBytes}-byte output limit.`));
        return target;
      }
      return target + chunk.toString();
    };
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
    child.once('error', (error) => finish(reject, error));
    child.once('close', (code) => {
      clearTimeout(forceKillTimer);
      if (settled) return;
      if (code !== 0) {
        finish(reject, new Error(stderr.trim() || `${options.executable} exited with code ${code}.`));
        return;
      }
      finish(resolve, { stdout, stderr, code });
    });
    if (options.input) child.stdin.write(options.input);
    child.stdin.end();
  });
}
