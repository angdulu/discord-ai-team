// Self-contained, XSS-safe Markdown + GFM table + LaTeX math renderer.
// Used in the browser web UI (upgraded with KaTeX when available) and tested in Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WebUiMarkdown = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SENTINEL = '\u0000';

  function escapeHtml(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (/^https?:\/\//i.test(trimmed) || /^#[a-zA-Z0-9_-]+$/.test(trimmed)) return trimmed;
    return null;
  }

  const TEX_SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε',
    varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι',
    kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ',
    pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ',
    phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ',
    Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    sum: '∑', prod: '∏', int: '∫', infty: '∞', partial: '∂',
    nabla: '∇', pm: '±', mp: '∓', times: '×', div: '÷',
    cdot: '·', ast: '∗', star: '⋆', leq: '≤', le: '≤',
    geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
    equiv: '≡', sim: '∼', simeq: '≃', propto: '∝', to: '→',
    rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
    leftrightarrow: '↔', Leftrightarrow: '⇔', mapsto: '↦',
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆',
    cup: '∪', cap: '∩', forall: '∀', exists: '∃',
    neg: '¬', land: '∧', lor: '∨', therefore: '∴', because: '∵',
    dots: '…', ldots: '…', cdots: '⋯', degree: '°', prime: '′',
  };

  function readBraced(str, start) {
    if (str[start] !== '{') return null;
    let depth = 0;
    for (let i = start; i < str.length; i++) {
      if (str[i] === '\\') { i++; continue; }
      if (str[i] === '{') depth++;
      else if (str[i] === '}') {
        depth--;
        if (depth === 0) return { content: str.slice(start + 1, i), end: i + 1 };
      }
    }
    return null;
  }

  function convertTexInner(tex) {
    let out = '';
    let i = 0;
    while (i < tex.length) {
      const ch = tex[i];
      if (ch === '\\') {
        const rest = tex.slice(i + 1);
        const cmdMatch = rest.match(/^([a-zA-Z]+|.)/);
        if (!cmdMatch) { i++; continue; }
        const cmd = cmdMatch[1];
        i += 1 + cmd.length;
        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
          while (tex[i] === ' ') i++;
          const num = readBraced(tex, i);
          if (num) {
            i = num.end;
            while (tex[i] === ' ') i++;
            const den = readBraced(tex, i);
            if (den) {
              i = den.end;
              out += `<span class="math-frac"><span class="math-num">${convertTexInner(num.content)}</span><span class="math-den">${convertTexInner(den.content)}</span></span>`;
              continue;
            }
          }
          out += escapeHtml(`\\${cmd}`);
        } else if (cmd === 'sqrt') {
          while (tex[i] === ' ') i++;
          const arg = readBraced(tex, i);
          if (arg) {
            i = arg.end;
            out += `√<span class="math-rad">${convertTexInner(arg.content)}</span>`;
          } else {
            out += '√';
          }
        } else if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'mathbb' || cmd === 'mathit') {
          while (tex[i] === ' ') i++;
          const arg = readBraced(tex, i);
          if (arg) {
            i = arg.end;
            const cls = cmd === 'mathbf' ? 'strong' : 'span';
            out += `<${cls}>${escapeHtml(arg.content)}</${cls}>`;
          }
        } else if (cmd === 'left' || cmd === 'right') {
          continue;
        } else if (TEX_SYMBOLS[cmd]) {
          out += TEX_SYMBOLS[cmd];
        } else if (cmd === '{' || cmd === '}' || cmd === '%' || cmd === '$' || cmd === '&' || cmd === '#' || cmd === '_') {
          out += escapeHtml(cmd);
        } else if (cmd === '\\') {
          out += '<br>';
        } else {
          out += escapeHtml(cmd);
        }
        continue;
      }
      if ((ch === '^' || ch === '_') && i + 1 < tex.length) {
        const tag = ch === '^' ? 'sup' : 'sub';
        let j = i + 1;
        while (tex[j] === ' ') j++;
        if (tex[j] === '{') {
          const grp = readBraced(tex, j);
          if (grp) {
            out += `<${tag}>${convertTexInner(grp.content)}</${tag}>`;
            i = grp.end;
            continue;
          }
        } else if (tex[j] === '\\') {
          const m = tex.slice(j + 1).match(/^[a-zA-Z]+/);
          if (m) {
            const sym = TEX_SYMBOLS[m[0]] || escapeHtml(m[0]);
            out += `<${tag}>${sym}</${tag}>`;
            i = j + 1 + m[0].length;
            continue;
          }
        } else if (tex[j]) {
          out += `<${tag}>${escapeHtml(tex[j])}</${tag}>`;
          i = j + 1;
          continue;
        }
      }
      if (ch === '{' || ch === '}') { i++; continue; }
      out += escapeHtml(ch);
      i++;
    }
    return out;
  }

  function renderFallbackMath(tex) {
    return `<span class="math-fallback">${convertTexInner(String(tex || '').trim())}</span>`;
  }

  function isLikelyMathContent(inner) {
    if (!inner || !inner.trim()) return false;
    // Reject pure currency amounts like "$0.17$" or "$1,200$"
    if (/^[\d.,\s]+$/.test(inner)) return false;
    return true;
  }

  function extractInlineMath(text, tokens) {
    // Handle \( ... \) first
    text = text.replace(/\\\((.+?)\\\)/g, (_, inner) => {
      const idx = tokens.length;
      tokens.push({ type: 'math-inline', tex: inner.trim() });
      return `${SENTINEL}MI${idx}${SENTINEL}`;
    });

    // Currency-safe single-$ inline math scanner (single line only)
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (text[i] === '\\' && text[i + 1] === '$') {
        out += '\\$';
        i += 2;
        continue;
      }
      if (text[i] === '$' && text[i + 1] !== '$') {
        const next = text[i + 1];
        if (!next || /\s/.test(next)) {
          out += '$';
          i++;
          continue;
        }
        let close = -1;
        for (let j = i + 1; j < text.length; j++) {
          if (text[j] === '\n') break;
          if (text[j] === '\\' && j + 1 < text.length) { j++; continue; }
          if (text[j] === '$' && text[j + 1] !== '$') {
            const prev = text[j - 1];
            const after = text[j + 1];
            if (!/\s/.test(prev) && (!after || !/\d/.test(after))) {
              close = j;
              break;
            }
          }
        }
        if (close > i + 1) {
          const inner = text.slice(i + 1, close);
          if (isLikelyMathContent(inner)) {
            const idx = tokens.length;
            tokens.push({ type: 'math-inline', tex: inner });
            out += `${SENTINEL}MI${idx}${SENTINEL}`;
            i = close + 1;
            continue;
          }
        }
      }
      out += text[i];
      i++;
    }
    return out;
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && s[i + 1] === '|') {
        cur += '|';
        i++;
      } else if (s[i] === '|') {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += s[i];
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableSeparator(line, expectedCols) {
    if (!line || !line.includes('-') || !line.includes('|')) return null;
    const cells = splitTableRow(line);
    if (cells.length < 1) return null;
    if (expectedCols && cells.length !== expectedCols) return null;
    const aligns = [];
    for (const cell of cells) {
      if (!/^:?-{2,}:?$/.test(cell)) return null;
      if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
      else if (cell.endsWith(':')) aligns.push('right');
      else if (cell.startsWith(':')) aligns.push('left');
      else aligns.push(null);
    }
    return aligns;
  }

  function renderMarkdown(source) {
    const raw = String(source || '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
    if (!raw.trim()) return '';

    const tokens = [];

    // 1. Extract fenced code blocks (including unclosed trailing fence during streaming)
    const lines = raw.split('\n');
    const withoutFences = [];
    for (let i = 0; i < lines.length; i++) {
      const open = lines[i].match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (!open) {
        withoutFences.push(lines[i]);
        continue;
      }
      const fenceChar = open[1][0];
      const fenceLen = open[1].length;
      const lang = open[2].trim().split(/\s+/)[0] || '';
      const body = [];
      let closed = false;
      for (let j = i + 1; j < lines.length; j++) {
        const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(lines[j])) {
          i = j;
          closed = true;
          break;
        }
        body.push(lines[j]);
      }
      if (!closed) i = lines.length;
      const idx = tokens.length;
      tokens.push({ type: 'codeblock', lang, code: body.join('\n') });
      withoutFences.push(`${SENTINEL}CB${idx}${SENTINEL}`);
    }
    let text = withoutFences.join('\n');

    // 2. Extract inline code spans before math/table parsing
    text = text.replace(/(`+)([^\n`]+?)\1/g, (_, _ticks, code) => {
      const idx = tokens.length;
      tokens.push({ type: 'inlinecode', code });
      return `${SENTINEL}IC${idx}${SENTINEL}`;
    });

    // 3. Extract display math blocks ($$...$$ and \[...\])
    text = text.replace(/(^|[^\\])\$\$([\s\S]+?)\$\$/g, (_, pre, inner) => {
      const idx = tokens.length;
      tokens.push({ type: 'math-block', tex: inner.trim() });
      return `${pre}\n${SENTINEL}MB${idx}${SENTINEL}\n`;
    });
    text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_, inner) => {
      const idx = tokens.length;
      tokens.push({ type: 'math-block', tex: inner.trim() });
      return `\n${SENTINEL}MB${idx}${SENTINEL}\n`;
    });

    // 4. Extract inline math
    text = extractInlineMath(text, tokens);

    function renderInline(line) {
      let s = escapeHtml(line);
      s = s.replace(/\\\$/g, '$');
      // Links [label](url)
      s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
        const safe = safeUrl(url.replace(/&amp;/g, '&'));
        if (!safe) return `${label} (${escapeHtml(url)})`;
        return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      });
      // Bold, italic, strikethrough
      s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
      s = s.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
      s = s.replace(/(^|[^\w*])\*([^*\n]+?)\*(?=[^\w*]|$)/g, '$1<em>$2</em>');
      s = s.replace(/(^|[^\w_])_([^_\n]+?)_(?=[^\w_]|$)/g, '$1<em>$2</em>');
      // Restore inline tokens (inline code, inline math)
      s = s.replace(/\u0000(IC|MI)(\d+)\u0000/g, (_, kind, idStr) => {
        const tok = tokens[Number(idStr)];
        if (!tok) return '';
        if (kind === 'IC') return `<code>${escapeHtml(tok.code)}</code>`;
        return `<span class="math-inline" data-math="${escapeHtml(tok.tex)}" data-display="false">${renderFallbackMath(tok.tex)}</span>`;
      });
      return s;
    }

    function restoreBlockToken(trimmed) {
      const cb = trimmed.match(/^\u0000CB(\d+)\u0000$/);
      if (cb) {
        const tok = tokens[Number(cb[1])];
        if (!tok) return '';
        const langLabel = tok.lang ? escapeHtml(tok.lang) : 'text';
        return `<div class="code-wrap"><div class="code-head"><span class="code-lang">${langLabel}</span><button type="button" class="copy-btn" data-copy-code="1">Copy</button></div><pre><code${tok.lang ? ` class="language-${escapeHtml(tok.lang)}"` : ''}>${escapeHtml(tok.code)}</code></pre></div>`;
      }
      const mb = trimmed.match(/^\u0000MB(\d+)\u0000$/);
      if (mb) {
        const tok = tokens[Number(mb[1])];
        if (!tok) return '';
        return `<div class="math-block" data-math="${escapeHtml(tok.tex)}" data-display="true">${renderFallbackMath(tok.tex)}</div>`;
      }
      return null;
    }

    // 5. Block-level parser
    const blockLines = text.split('\n');
    const html = [];
    for (let i = 0; i < blockLines.length; i++) {
      const line = blockLines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;

      const tokenHtml = restoreBlockToken(trimmed);
      if (tokenHtml !== null) { html.push(tokenHtml); continue; }

      // Heading
      const heading = line.match(/^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/);
      if (heading) {
        const level = heading[1].length;
        html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
        continue;
      }

      // Horizontal rule
      if (/^[ \t]{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        html.push('<hr>');
        continue;
      }

      // GFM Pipe Table (header + separator + rows)
      if (line.includes('|') && i + 1 < blockLines.length) {
        const headerCells = splitTableRow(line);
        const aligns = parseTableSeparator(blockLines[i + 1], headerCells.length);
        if (aligns) {
          const ths = headerCells.map((cell, idx) => {
            const align = aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '';
            return `<th${align}>${renderInline(cell)}</th>`;
          }).join('');
          const rows = [];
          let r = i + 2;
          while (r < blockLines.length && blockLines[r].trim() && blockLines[r].includes('|') && !/^\u0000(CB|MB)\d+\u0000$/.test(blockLines[r].trim())) {
            const rowCells = splitTableRow(blockLines[r]);
            const tds = headerCells.map((_, idx) => {
              const align = aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '';
              return `<td${align}>${renderInline(rowCells[idx] || '')}</td>`;
            }).join('');
            rows.push(`<tr>${tds}</tr>`);
            r++;
          }
          i = r - 1;
          html.push(`<div class="table-scroll"><table><thead><tr>${ths}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`);
          continue;
        }
      }

      // Blockquote
      if (/^[ \t]{0,3}> ?/.test(line)) {
        const quoteLines = [];
        while (i < blockLines.length && /^[ \t]{0,3}> ?/.test(blockLines[i])) {
          quoteLines.push(blockLines[i].replace(/^[ \t]{0,3}> ?/, ''));
          i++;
        }
        i--;
        html.push(`<blockquote>${quoteLines.map((l) => renderInline(l)).join('<br>')}</blockquote>`);
        continue;
      }

      // Unordered / Task / Ordered list
      const ulMatch = line.match(/^[ \t]{0,3}[-*+][ \t]+(.+)$/);
      const olMatch = line.match(/^[ \t]{0,3}\d+\.[ \t]+(.+)$/);
      if (ulMatch || olMatch) {
        const ordered = Boolean(olMatch);
        const tag = ordered ? 'ol' : 'ul';
        const re = ordered ? /^[ \t]{0,3}\d+\.[ \t]+(.+)$/ : /^[ \t]{0,3}[-*+][ \t]+(.+)$/;
        const items = [];
        while (i < blockLines.length) {
          const m = blockLines[i].match(re);
          if (!m) break;
          let content = m[1];
          const task = !ordered && content.match(/^\[( |x|X)\][ \t]+(.+)$/);
          if (task) {
            const checked = task[1].toLowerCase() === 'x';
            items.push(`<li class="task-item"><input type="checkbox" disabled${checked ? ' checked' : ''}> <span>${renderInline(task[2])}</span></li>`);
          } else {
            items.push(`<li>${renderInline(content)}</li>`);
          }
          i++;
        }
        i--;
        html.push(`<${tag}>${items.join('')}</${tag}>`);
        continue;
      }

      // Paragraph (stop before block tokens, headings, tables, lists, quotes, hr)
      const para = [line];
      while (i + 1 < blockLines.length) {
        const next = blockLines[i + 1];
        const nextTrim = next.trim();
        if (!nextTrim) break;
        if (/^\u0000(CB|MB)\d+\u0000$/.test(nextTrim)) break;
        if (/^[ \t]{0,3}(#{1,6}[ \t]|> ?|[-*+][ \t]|\d+\.[ \t]|([-*_])(?:\s*\2){2,}\s*$)/.test(next)) break;
        if (next.includes('|') && i + 2 < blockLines.length && parseTableSeparator(blockLines[i + 2], splitTableRow(next).length)) break;
        para.push(next);
        i++;
      }
      html.push(`<p>${para.map((l) => renderInline(l)).join('<br>')}</p>`);
    }

    return html.join('\n');
  }

  function renderMathInElement(container) {
    if (!container || typeof globalThis.katex?.render !== 'function') return;
    const nodes = container.querySelectorAll('.math-block, .math-inline');
    for (const node of nodes) {
      const tex = node.getAttribute('data-math');
      if (!tex) continue;
      const displayMode = node.getAttribute('data-display') === 'true';
      try {
        globalThis.katex.render(tex, node, { displayMode, throwOnError: false });
      } catch {
        // Keep fallback rendering on parse edge cases
      }
    }
  }

  return { escapeHtml, renderMarkdown, renderFallbackMath, renderMathInElement, isLikelyMathContent };
});
