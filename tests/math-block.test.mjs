import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
globalThis.marked = require('../node_modules/marked');
const { staticMdToHtml } = await import('../out/client/markdown.js');
const { startState, highlightLine } = await import('../out/edit/highlight.js');

test('mathBlock: fenced $$\\n...\\n$$', () => {
  const html = staticMdToHtml('$$\nx + y\n$$');
  assert.match(html, /^<pre class="md-math-block">x \+ y<\/pre>\n?$/);
});

test('mathBlock: single-line $$...$$ followed by prose and multi-line $$...$$', () => {
  const src = String.raw`Suppose $f$ is linear:

$$f(\vec e_1 \wedge \vec e_2) = f(\vec e_1) \wedge f(\vec e_2).$$

In other words, you can describe it on basis vectors.

$$(a\vec e_1 + b\vec e_2) \wedge (c \vec e_1 + d \vec e_2)\\
=(ad - bc)(\vec e_1 \wedge \vec e_2)$$

This is the determinant.`;
  const html = staticMdToHtml(src);
  assert.match(html, /<pre class="md-math-block">f\(\\vec e_1 \\wedge \\vec e_2\) = f\(\\vec e_1\) \\wedge f\(\\vec e_2\)\.<\/pre>/);
  assert.match(html, /<p>In other words, you can describe it on basis vectors\.<\/p>/);
  assert.match(html, /<pre class="md-math-block">\(a\\vec e_1 \+ b\\vec e_2\) \\wedge \(c \\vec e_1 \+ d \\vec e_2\)\\\\\n=\(ad - bc\)\(\\vec e_1 \\wedge \\vec e_2\)<\/pre>/);
  assert.match(html, /<p>This is the determinant\.<\/p>/);
});

test('mathBlock: $$...$$ with trailing text on same line stays inline', () => {
  const src = '$$a$$ is an equation.\n\n$$b$$';
  const html = staticMdToHtml(src);
  assert.match(html, /<p><pre class="md-math-block">a<\/pre> is an equation\.<\/p>/);
  assert.match(html, /<pre class="md-math-block">b<\/pre>/);
});

test('highlight: multi-line $$ block in body stays code until closing $$', () => {
  const state = startState();
  const tokensOf = (line) =>
    highlightLine(line, state).map(({ from, to, type }) => ({ text: line.slice(from, to), type }));
  tokensOf('- {= block}');
  tokensOf('  ~~~');
  assert.deepEqual(tokensOf('  $$(a_1 + b_1)\\'), [{ text: '  $$(a_1 + b_1)\\', type: 'code' }]);
  assert.deepEqual(tokensOf('  =(ad - bc)$$'), [{ text: '  =(ad - bc)$$', type: 'code' }]);
  const after = tokensOf('  **bold**');
  assert.equal(after.some((t) => t.type === 'strong'), true);
});
