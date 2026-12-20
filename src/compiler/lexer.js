/**
 * JHP template tokenizer.
 *
 * A .jhp template is HTML with embedded JavaScript blocks:
 *
 *   <?js  ...javascript...        js?>
 *   <?js= expression              js?>
 *
 * The tokenizer splits the file into `text`, `code` and `echo` segments and
 * keeps exact source line numbers so that both compile errors and runtime
 * stack traces can be mapped back to the template.
 */

export const OPEN_TAG = '<?js';
export const CLOSE_TAG = 'js?>';

/** Byte offsets of every line start, used for offset -> line lookups. */
export function computeLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 1-based line number for a character offset. */
export function lineOf(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** Column (1-based) of an offset inside its line. */
export function columnOf(lineStarts, offset) {
  const line = lineOf(lineStarts, offset);
  return offset - lineStarts[line - 1] + 1;
}

// Characters after which a `/` starts a regular expression instead of a division.
const REGEX_PREFIX_CHARS = new Set('(,=:[!&|?{};+-*%~^<>'.split(''));

function previousSignificantChar(source, pos) {
  let i = pos - 1;
  while (i >= 0) {
    const c = source[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i--;
      continue;
    }
    return c;
  }
  return '';
}

/**
 * Scan JavaScript source starting at `pos` until the closing tag is found at
 * top level (i.e. not inside a string, template literal, comment or regexp).
 *
 * Several candidates are allowed so `js?>` and a bare `?>` (PHP habit) both
 * close a block; the first matching candidate in the list wins.
 *
 * @returns {{ end: number, terminated: boolean, tag: string|null }}
 */
function scanCode(source, pos, closeTags) {
  const candidates = Array.isArray(closeTags) ? closeTags : [closeTags];
  const matchClose = (at) => {
    for (const tag of candidates) {
      if (source.startsWith(tag, at)) return tag;
    }
    return null;
  };
  const stack = ['code'];
  const braceDepth = [0];
  let i = pos;

  const top = () => stack[stack.length - 1];

  while (i < source.length) {
    const ctx = top();
    const ch = source[i];
    const next = source[i + 1];

    switch (ctx) {
      case 'code': {
        const tag = matchClose(i);
        if (tag !== null) return { end: i, terminated: true, tag };

        if (ch === "'") { stack.push('single'); i++; continue; }
        if (ch === '"') { stack.push('double'); i++; continue; }
        if (ch === '`') { stack.push('template'); i++; continue; }

        if (ch === '/' && next === '/') { stack.push('line-comment'); i += 2; continue; }
        if (ch === '/' && next === '*') { stack.push('block-comment'); i += 2; continue; }

        if (ch === '/') {
          const prev = previousSignificantChar(source, i);
          if (prev === '' || REGEX_PREFIX_CHARS.has(prev)) {
            stack.push('regex');
            i++;
            continue;
          }
        }

        if (ch === '{') braceDepth[braceDepth.length - 1]++;
        if (ch === '}') {
          if (braceDepth[braceDepth.length - 1] === 0 && stack.length > 1 && top() === 'template-expr') {
            stack.pop();
            braceDepth.pop();
            i++;
            continue;
          }
          braceDepth[braceDepth.length - 1]--;
        }

        i++;
        continue;
      }

      case 'single':
        if (ch === '\\') { i += 2; continue; }
        if (ch === "'") { stack.pop(); i++; continue; }
        if (ch === '\n') { stack.pop(); i++; continue; } // unterminated string: recover
        i++;
        continue;

      case 'double':
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') { stack.pop(); i++; continue; }
        if (ch === '\n') { stack.pop(); i++; continue; }
        i++;
        continue;

      case 'template':
        if (ch === '\\') { i += 2; continue; }
        if (ch === '`') { stack.pop(); i++; continue; }
        if (ch === '$' && next === '{') {
          stack.push('template-expr');
          braceDepth.push(0);
          i += 2;
          continue;
        }
        i++;
        continue;

      case 'template-expr':
        // Behaves like code, the `}` handling above pops back into the template.
        if (ch === "'") { stack.push('single'); i++; continue; }
        if (ch === '"') { stack.push('double'); i++; continue; }
        if (ch === '`') { stack.push('template'); i++; continue; }
        if (ch === '/' && next === '/') { stack.push('line-comment'); i += 2; continue; }
        if (ch === '/' && next === '*') { stack.push('block-comment'); i += 2; continue; }
        if (ch === '{') braceDepth[braceDepth.length - 1]++;
        if (ch === '}') {
          if (braceDepth[braceDepth.length - 1] === 0) {
            stack.pop();
            braceDepth.pop();
            i++;
            continue;
          }
          braceDepth[braceDepth.length - 1]--;
        }
        i++;
        continue;

      case 'line-comment':
        if (ch === '\n') { stack.pop(); i++; continue; }
        i++;
        continue;

      case 'block-comment':
        if (ch === '*' && next === '/') { stack.pop(); i += 2; continue; }
        i++;
        continue;

      case 'regex': {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') {
          // character class: `/` inside it does not terminate the regexp
          let j = i + 1;
          while (j < source.length && source[j] !== ']') {
            if (source[j] === '\\') j++;
            j++;
          }
          i = j + 1;
          continue;
        }
        if (ch === '/') {
          stack.pop();
          i++;
          // skip flags
          while (i < source.length && /[a-z]/i.test(source[i])) i++;
          continue;
        }
        if (ch === '\n') { stack.pop(); i++; continue; }
        i++;
        continue;
      }

      default:
        i++;
    }
  }

  return { end: source.length, terminated: false, tag: null };
}

/**
 * Split template source into segments.
 *
 * @param {string} source
 * @param {{openTag?: string, closeTag?: string}} [options]
 * @returns {Array<{type: 'text'|'code'|'echo', content: string, line: number, offset: number}>}
 */
export function tokenize(source, options = {}) {
  const openTag = options.openTag || OPEN_TAG;
  // `js?>` is the documented form; a bare `?>` is accepted too because that is
  // what people (and PHP) write by reflex. A custom close tag stays strict.
  const closeTags = options.closeTag
    ? [options.closeTag].concat(options.closeTag === CLOSE_TAG ? ['?>'] : [])
    : [CLOSE_TAG, '?>'];
  const lineStarts = computeLineStarts(source);
  const segments = [];
  let pos = 0;
  // PHP eats a single newline directly after a closing tag; JHP does the same so
  // templates do not accumulate blank lines around code blocks.
  let eatLeadingNewline = false;

  const pushText = (start, end) => {
    let from = start;
    if (eatLeadingNewline) {
      if (source.startsWith('\r\n', from)) from += 2;
      else if (source[from] === '\n') from += 1;
      else if (source[from] === '\r') from += 1;
    }
    eatLeadingNewline = false;
    if (from >= end) return;
    segments.push({
      type: 'text',
      content: source.slice(from, end),
      line: lineOf(lineStarts, from),
      offset: from,
    });
  };

  while (pos < source.length) {
    const open = source.indexOf(openTag, pos);
    if (open === -1) break;

    if (open > pos) pushText(pos, open);

    let codeStart = open + openTag.length;
    let type = 'code';
    if (source[codeStart] === '=') {
      type = 'echo';
      codeStart++;
    }

    const { end, tag } = scanCode(source, codeStart, closeTags);
    const content = source.slice(codeStart, end);

    segments.push({
      type,
      content,
      line: lineOf(lineStarts, codeStart),
      offset: codeStart,
    });

    if (!tag) {
      // Unterminated block: keep everything until EOF and let the compiler
      // report a proper parse error.
      segments.push({
        type: 'parse-error',
        content: 'Unterminated code block: missing closing tag '
          + closeTags.map((t) => '"' + t + '"').join(' or '),
        line: lineOf(lineStarts, open),
        offset: open,
      });
      pos = source.length;
      break;
    }

    pos = end + tag.length;
    eatLeadingNewline = true;
  }

  if (pos < source.length) pushText(pos, source.length);

  return segments;
}
