import { spawn } from 'node:child_process';

/** Kills a child process and its entire process tree (cross-platform). */
export function killProcessTree(child, { signal = 'SIGKILL' } = {}) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      });
    } else {
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* group may already be gone */
      }
      try {
        child.kill(signal);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Spawns a child process with:
 *  - bounded stdout/stderr tails (no unbounded memory growth)
 *  - line callbacks (handles \n, \r\n and \r progress updates)
 *  - hard timeout + process-tree kill
 *  - AbortSignal support
 * Never rejects; always resolves with a result object.
 */
export function runProcess({
  command,
  args = [],
  cwd,
  env = process.env,
  timeoutMs = 10 * 60_000,
  signal,
  onStdoutLine = null,
  onStderrLine = null,
  maxTailChars = 16_000,
  label = 'process',
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnError: err,
        stderrTail: err?.message || String(err),
        stdoutTail: '',
        durationMs: 0,
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let abortReason = null;
    let spawnError = null;
    let stderrTail = '';
    let stdoutTail = '';
    let pendingTimer = null;
    let hardKillTimer = null;
    let timeoutTimer = null;
    let outBuf = '';
    let errBuf = '';

    const append = (tail, chunk) => {
      const next = tail + chunk;
      return next.length > maxTailChars ? next.slice(-maxTailChars) : next;
    };

    const flushLines = (which, final = false) => {
      const buf = which === 'out' ? outBuf : errBuf;
      const lines = [];
      let rest = '';
      if (final) {
        if (buf.length > 0) lines.push(buf);
      } else {
        // Split on \r\n, \n or \r
        let start = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const ch = buf[i];
          if (ch === '\n' || ch === '\r') {
            lines.push(buf.slice(start, i));
            if (ch === '\r' && buf[i + 1] === '\n') i += 1;
            start = i + 1;
          }
        }
        rest = buf.slice(start);
        if (rest.length > 64_000) rest = rest.slice(-8000);
      }
      if (which === 'out') outBuf = rest;
      else errBuf = rest;
      const callback = which === 'out' ? onStdoutLine : onStderrLine;
      if (!callback) return;
      for (const line of lines) {
        if (!line) continue;
        try {
          callback(line);
        } catch {
          /* never let a callback break the process handling */
        }
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutTail = append(stdoutTail, chunk);
      outBuf += chunk;
      flushLines('out');
    });
    child.stderr?.on('data', (chunk) => {
      stderrTail = append(stderrTail, chunk);
      errBuf += chunk;
      flushLines('err');
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (pendingTimer) clearTimeout(pendingTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
      resolve({ ...result, durationMs: Date.now() - started });
    };

    const terminate = (kind, reason) => {
      if (kind === 'timeout') timedOut = true;
      if (kind === 'abort') {
        aborted = true;
        abortReason = reason || null;
      }
      killProcessTree(child);
      if (!hardKillTimer) {
        hardKillTimer = setTimeout(() => {
          flushLines('out', true);
          flushLines('err', true);
          finish({
            code: null,
            signal: 'SIGKILL',
            timedOut,
            aborted,
            abortReason,
            spawnError,
            stderrTail,
            stdoutTail,
          });
        }, 4000);
        hardKillTimer.unref?.();
      }
    };

    const abortHandler = () => terminate('abort', signal?.reason);
    if (signal) {
      if (signal.aborted) {
        terminate('abort', signal.reason);
      } else {
        signal.addEventListener('abort', abortHandler, { once: true });
      }
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => terminate('timeout'), timeoutMs);
      timeoutTimer.unref?.();
    }

    child.on('error', (err) => {
      spawnError = err;
      flushLines('out', true);
      flushLines('err', true);
      finish({ code: null, signal: null, timedOut, aborted, abortReason, spawnError, stderrTail, stdoutTail });
    });

    child.on('close', (code, sig) => {
      flushLines('out', true);
      flushLines('err', true);
      finish({ code, signal: sig, timedOut, aborted, abortReason, spawnError, stderrTail, stdoutTail });
    });
  });
}
