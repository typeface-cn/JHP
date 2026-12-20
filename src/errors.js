/**
 * JHP error types and pretty error rendering.
 */

export class JhpError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = options.name || 'JhpError';
    this.kind = options.kind || 'Error'; // ParseError | FatalError | Warning | Notice | Recovery
    this.file = options.file || null;
    this.line = options.line || null;
    this.column = options.column || null;
    this.snippet = options.snippet || null;
    this.trace = options.trace || null;
    this.context = options.context || null;
  }
}

export class JhpParseError extends JhpError {
  constructor(message, options = {}) {
    super(message, { ...options, name: 'JhpParseError', kind: 'Parse error' });
  }
}

export class JhpFatalError extends JhpError {
  constructor(message, options = {}) {
    super(message, { ...options, name: 'JhpFatalError', kind: 'Fatal error' });
  }
}

/** Thrown by `die()` / `jhp_exit()` to unwind cleanly (like PHP's exit). */
export class JhpExit extends Error {
  constructor(status = 0, message = '') {
    super(message || 'JHP exit');
    this.name = 'JhpExit';
    this.status = status;
    this.message2 = message;
  }
}

/** Control-flow helper used by `header('HTTP/1.1 404 Not Found')` style calls. */
export class JhpResponseSent extends Error {
  constructor() {
    super('Response already sent');
    this.name = 'JhpResponseSent';
  }
}

const KIND_COLORS = {
  'Parse error': '\u001b[35m',
  'Fatal error': '\u001b[31m',
  Warning: '\u001b[33m',
  Notice: '\u001b[36m',
};

/**
 * Renders an error as plain text (CLI / logs).
 */
export function formatErrorText(err, { color = false } = {}) {
  const c = color ? (KIND_COLORS[err.kind] || '\u001b[31m') : '';
  const reset = color ? '\u001b[0m' : '';
  const bold = color ? '\u001b[1m' : '';
  const kind = err.kind || 'Error';
  const where = err.file ? ` in ${err.file}${err.line ? ' on line ' + err.line : ''}` : '';
  let out = `${c}${kind}${reset}: ${bold}${err.message}${reset}${where}`;
  if (err.snippet) out += '\n' + err.snippet;
  if (err.trace) out += '\n\nStack trace:\n' + err.trace;
  return out;
}

/**
 * Renders an error as an HTML page (web SAPIs).
 */
export function formatErrorHtml(err, { title = 'JHP Error' } = {}) {
  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const where = err.file
    ? esc(err.file) + (err.line ? ':' + esc(err.line) : '') + (err.column ? ':' + esc(err.column) : '')
    : 'unknown';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
 body{font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:32px}
 h1{font-size:18px;margin:0 0 4px;color:#ff6b6b;font-weight:600}
 .where{color:#8b949e;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;margin-bottom:20px}
 pre{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:14px 16px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#c9d1d9}
 .kind{display:inline-block;background:#ff6b6b1a;color:#ff8e8e;border:1px solid #ff6b6b33;border-radius:999px;padding:1px 10px;font-size:12px;margin-bottom:14px}
 .foot{margin-top:22px;color:#484f58;font-size:12px}
</style></head><body>
<span class="kind">${esc(err.kind || 'Error')}</span>
<h1>${esc(err.message)}</h1>
<div class="where">${where}</div>
${err.snippet ? '<pre>' + esc(err.snippet) + '</pre>' : ''}
${err.trace ? '<pre>' + esc(err.trace) + '</pre>' : ''}
<div class="foot">JHP ${esc(err.context?.version || '')}</div>
</body></html>`;
}

/**
 * Builds a code excerpt with a caret pointing at the offending column.
 */
export function buildSnippet(source, line, column, { radius = 3 } = {}) {
  if (!source || !line) return null;
  const lines = source.split(/\r?\n/);
  const from = Math.max(1, line - radius);
  const to = Math.min(lines.length, line + radius);
  const width = String(to).length;
  const out = [];
  for (let n = from; n <= to; n++) {
    const marker = n === line ? '> ' : '  ';
    out.push(`${marker}${String(n).padStart(width)} | ${lines[n - 1]}`);
    if (n === line && column) {
      out.push(`  ${' '.repeat(width)} | ${' '.repeat(Math.max(0, column - 1))}^`);
    }
  }
  return out.join('\n');
}
