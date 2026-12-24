const WIN_BACKSLASH_DEST_RE =
  /^(?:file:\/\/\/?)?(?:[A-Za-z]:\\|\.\.?\\|\\\\[^\\/\s]+\\|[A-Za-z0-9._-]+\\)/;

function rewriteWindowsMarkdownLinksInSegment(seg: string): string {
  if (!seg.includes('\\')) return seg;
  let out = '';
  let pos = 0;

  while (pos < seg.length) {
    const openBracket = seg.indexOf('[', pos);
    if (openBracket < 0) {
      out += seg.slice(pos);
      break;
    }

    // Match balanced brackets for label (e.g. `[查看截图]` or `![[测试]图](...)`)
    let bDepth = 1;
    let closeBracket = -1;
    for (let k = openBracket + 1; k < seg.length; k += 1) {
      if (seg[k] === '\\' && k + 1 < seg.length) {
        k += 1;
        continue;
      }
      if (seg[k] === '[') bDepth += 1;
      else if (seg[k] === ']') {
        bDepth -= 1;
        if (bDepth === 0) {
          closeBracket = k;
          break;
        }
      }
    }

    if (closeBracket < 0 || seg[closeBracket + 1] !== '(') {
      out += seg.slice(pos, openBracket + 1);
      pos = openBracket + 1;
      continue;
    }

    const destStart = closeBracket + 2;
    let cursor = destStart;
    while (cursor < seg.length && (seg[cursor] === ' ' || seg[cursor] === '\t')) {
      cursor += 1;
    }

    if (seg[cursor] === '<') {
      const gt = seg.indexOf('>', cursor + 1);
      if (gt > cursor) {
        // After `>`, allow optional whitespace + quoted/parenthesized title before closing `)`
        let endParen = gt + 1;
        let inQuote: '' | '"' | "'" = '';
        let pDepth = 1;
        let foundClose = -1;
        while (endParen < seg.length) {
          const ch = seg[endParen];
          if (inQuote) {
            if (ch === '\\' && endParen + 1 < seg.length) {
              endParen += 2;
              continue;
            }
            if (ch === inQuote) inQuote = '';
          } else if (ch === '"' || ch === "'") {
            inQuote = ch;
          } else if (ch === '(') {
            pDepth += 1;
          } else if (ch === ')') {
            pDepth -= 1;
            if (pDepth === 0) {
              foundClose = endParen;
              break;
            }
          }
          endParen += 1;
        }
        if (foundClose > gt) {
          const dest = seg.slice(cursor + 1, gt);
          const trailing = seg.slice(gt + 1, foundClose);
          const normalizedDest = WIN_BACKSLASH_DEST_RE.test(dest) ? dest.replace(/\\/g, '/') : dest;
          out += `${seg.slice(pos, cursor + 1)}${normalizedDest}>${trailing})`;
          pos = foundClose + 1;
          continue;
        }
      }
      out += seg.slice(pos, destStart);
      pos = destStart;
      continue;
    }

    // Standard `(dest [title])` with balanced parentheses inside destination
    let pDepth = 1;
    let inQuote: '' | '"' | "'" = '';
    let closeParen = -1;
    for (let j = destStart; j < seg.length; j += 1) {
      const ch = seg[j];
      if (inQuote) {
        if (ch === '\\' && j + 1 < seg.length) {
          j += 1;
          continue;
        }
        if (ch === inQuote) inQuote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        // Only treat quote as opening a link title when preceded by whitespace
        if (j > destStart && /\s/.test(seg[j - 1])) {
          inQuote = ch;
        }
        continue;
      }
      if (ch === '(') pDepth += 1;
      else if (ch === ')') {
        pDepth -= 1;
        if (pDepth === 0) {
          closeParen = j;
          break;
        }
      }
    }

    if (closeParen < 0) {
      out += seg.slice(pos, destStart);
      pos = destStart;
      continue;
    }

    const inner = seg.slice(destStart, closeParen);
    const titleMatch = inner.match(
      /^([\s\S]*?)(\s+(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|\((?:\\.|[^()\r\n])*\)))$/
    );
    const rawDest = titleMatch ? titleMatch[1] : inner;
    const rawTitle = titleMatch ? titleMatch[2] : '';
    const leadingWsMatch = rawDest.match(/^(\s*)([\s\S]*)$/);
    const leadingWs = leadingWsMatch ? leadingWsMatch[1] : '';
    const trimmedDest = leadingWsMatch ? leadingWsMatch[2] : rawDest;
    const normalizedDest = WIN_BACKSLASH_DEST_RE.test(trimmedDest)
      ? trimmedDest.replace(/\\/g, '/')
      : trimmedDest;

    out += `${seg.slice(pos, destStart)}${leadingWs}${normalizedDest}${rawTitle})`;
    pos = closeParen + 1;
  }

  return out;
}

/**
 * CommonMark treats `\` before ASCII punctuation (e.g. `\.data`, `\.gemini`, `\_`, `\-`)
 * as a backslash escape inside `[label](destination)`, silently corrupting Windows paths
 * like `D:\app\.data\worktrees\foo.png` into `D:\app.data\worktrees\foo.png`.
 * Convert backslashes to forward slashes inside Windows-path Markdown link destinations
 * (drive paths, relative `.\`/`..\`/`.data\`/`screenshots\`, and UNC `\\server\share\`)
 * outside fenced code blocks and inline code spans before handing off to ReactMarkdown.
 */
export function normalizeWindowsMarkdownLinkPaths(markdown: string): string {
  if (!markdown || !markdown.includes('\\')) return markdown;
  const rewriteLine = (line: string): string => {
    // Preserve inline code spans (`...`) verbatim
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = rewriteWindowsMarkdownLinksInSegment(parts[i]);
    }
    return parts.join('');
  };

  const lines = markdown.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (!inFence) {
      lines[i] = rewriteLine(lines[i]);
    }
  }
  return lines.join('\n');
}
