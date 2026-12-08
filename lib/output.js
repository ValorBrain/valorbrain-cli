/**
 * Agent-first output helpers (inspired by cloudflare/cf).
 *
 * - `stdout` carries structured JSON (condensed 1-line JSON for non-TTY agents
 *   and pipes to save context tokens; pretty-printed JSON for human TTYs).
 * - Notices, warnings, and hints go strictly to `stderr`.
 */

export function isHumanTty(stream = process.stdout) {
  return Boolean(stream && stream.isTTY);
}

/** Format JSON: condensed single-line for agents/pipes, pretty for human TTYs. */
export function formatJson(value, { pretty } = {}) {
  const indent = pretty !== undefined ? (pretty ? 2 : 0) : (isHumanTty() ? 2 : 0);
  return indent > 0 ? JSON.stringify(value, null, indent) : JSON.stringify(value);
}

export function printJson(value, opts) {
  console.log(formatJson(value, opts));
}

export function notice(message) {
  console.error(message);
}
