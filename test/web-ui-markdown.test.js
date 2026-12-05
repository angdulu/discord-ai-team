const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdown, isLikelyMathContent } = require('../src/web-ui-markdown');

test('renders GFM pipe tables with alignment, escaped pipes, and inline math', () => {
  const md = [
    '| Metric | Formula | Cost |',
    '| :--- | :---: | ---: |',
    '| Energy | $E = mc^2$ | $0.17 |',
    '| Pipe \\| cell | `a|b` | **100%** |',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.match(html, /<div class="table-scroll"><table>/);
  assert.match(html, /<th style="text-align:left">Metric<\/th>/);
  assert.match(html, /<th style="text-align:center">Formula<\/th>/);
  assert.match(html, /<th style="text-align:right">Cost<\/th>/);
  assert.match(html, /data-math="E = mc\^2"/);
  assert.match(html, /<td style="text-align:right">\$0\.17<\/td>/);
  assert.match(html, /Pipe \| cell/);
  assert.match(html, /<code>a\|b<\/code>/);
  assert.match(html, /<strong>100%<\/strong>/);
});

test('renders inline and display math while excluding currency values', () => {
  const md = [
    'Price is $0.17 or between $5 and $10 (also $5.00-$10.00).',
    'Quadratic formula: $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$.',
    '',
    '$$',
    '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
    '$$',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.ok(html.includes('$0.17'), 'currency $0.17 stays literal');
  assert.ok(html.includes('$5 and $10'), 'currency range stays literal');
  assert.ok(html.includes('$5.00-$10.00'), 'hyphenated currency stays literal');
  assert.match(html, /class="math-inline" data-math="x = \\frac\{-b \\pm \\sqrt\{b\^2 - 4ac\}\}\{2a\}"/);
  assert.match(html, /class="math-block" data-math="\\sum_\{i=1\}\^n i = \\frac\{n\(n\+1\)\}\{2\}"/);
  assert.match(html, /class="math-frac"/);
  assert.equal(isLikelyMathContent('0.17'), false);
  assert.equal(isLikelyMathContent('x + y'), true);
});

test('protects code blocks and inline code, including unclosed streaming fences', () => {
  const md = [
    'Inline `$x^2$` and `|a|b|`.',
    '',
    '```js',
    'const price = "$5 + $10";',
    '```',
    '',
    '```python',
    'def streaming():',
    '    return "$y^2$"',
  ].join('\n');
  const html = renderMarkdown(md);
  assert.match(html, /<code>\$x\^2\$<\/code>/);
  assert.match(html, /<code>\|a\|b\|<\/code>/);
  assert.match(html, /class="language-js"/);
  assert.match(html, /class="language-python"/);
  assert.ok(!html.includes('data-math="y^2"'));
});

test('sanitizes HTML and dangerous link schemes while preserving >2000 char replies', () => {
  const longBody = 'Row | Val\n--- | ---\n' + Array.from({ length: 250 }, (_, i) => `k${i} | $x_${i}$`).join('\n');
  assert.ok(longBody.length > 2000);
  const html = renderMarkdown('<script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)\n\n' + longBody);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(html.includes('k249'));
  assert.ok(html.length > 4000);
});
