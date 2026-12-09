import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { parse } from '../out/shared/parser.js';
import { writeFrontmatter } from '../out/shared/frontmatter.js';

// Minimal stubs required by render-site's static markdown/type modules in Node.
if (typeof globalThis.window === 'undefined') {
  globalThis.window = { addEventListener() {} };
}
if (typeof globalThis.document === 'undefined') {
  globalThis.document = { createElement() { return {}; }, querySelector() { return null; }, addEventListener() {} };
}
if (typeof globalThis.marked === 'undefined') {
  const { createRequire } = await import('module');
  const require = createRequire(import.meta.url);
  const { dirname, join } = await import('path');
  const markedRoot = dirname(require.resolve('marked/package.json'));
  globalThis.marked = require(join(markedRoot, 'lib/marked.cjs'));
}
if (typeof globalThis.DOMPurify === 'undefined') {
  globalThis.DOMPurify = { sanitize: s => s };
}

const { renderSite } = await import('../out/build/render-site.js');

const TEMPLATE = readFileSync(new URL('../src/template.html', import.meta.url), 'utf8');

function buildFiles(files) {
  return renderSite({
    paths: Object.keys(files),
    read: p => files[p] ?? null,
    template: TEMPLATE,
    log: () => {},
    warn: () => {},
  });
}

test('frontmatter supports scalar, list, and empty-list extends', () => {
  const scalar = parse('---\nextends: ./base.rvmark\n---\n\n1. A');
  assert.deepEqual(scalar.head.meta.getAll('extends'), ['./base.rvmark']);

  const list = parse('---\nextends:\n  - ./a.rvmark\n  - ./b.rvmark\n---\n\n1. A');
  assert.deepEqual(list.head.meta.getAll('extends'), ['./a.rvmark', './b.rvmark']);

  const empty = parse('---\nextends: []\n---\n\n1. A');
  assert.equal(empty.head.meta.has('extends'), true);
  assert.deepEqual(empty.head.meta.getAll('extends'), ['']);

  const yamlOut = writeFrontmatter(list.head.meta);
  assert.match(yamlOut, /extends:/);
  assert.deepEqual(parse(`---\n${yamlOut}\n---\n\n1. A`).head.meta.getAll('extends'), ['./a.rvmark', './b.rvmark']);
});

test('page extends overrides directory index.rvmark default', () => {
  const out = buildFiles({
    'sub/index.rv.md': '[FromIndex {color: red}]\n\n1. SubIndex',
    'shared/base.rv.md': '[FromBase {color: blue}]\n\n1. Base',
    'sub/page.rv.md': '---\nextends: /shared/base\n---\n\n1. [FromBase] [FromIndex] Page',
  });
  const html = out.get('sub/page/index.html');
  assert.ok(html.includes('--tag-color:blue'));
  assert.ok(!html.includes('--tag-color:red'));
});

test('empty extends opts out of directory index.rvmark inheritance', () => {
  const out = buildFiles({
    'index.rv.md': '[FromIndex {color: red}]\n\n1. Root',
    'page.rv.md': '---\nextends: []\n---\n\n1. [FromIndex] Page',
  });
  const html = out.get('page/index.html');
  assert.ok(!html.includes('--tag-color:red'));
});

test('repeatable page extends uses later-wins precedence and C3 diamond order', () => {
  const out = buildFiles({
    'danger.rv.md': '[Badge {color: red}]\n\n1. Danger',
    'subtle.rv.md': '[Badge {color: gray}]\n\n1. Subtle',
    'warn.rv.md': '---\nextends: ./danger.rv.md\n---\n[Badge {color: orange}]\n\n1. Warn',
    'muted-danger.rv.md': '---\nextends:\n  - ./subtle.rv.md\n  - ./danger.rv.md\n---\n\n1. Muted',
    'both.rv.md': '---\nextends:\n  - ./warn.rv.md\n  - ./muted-danger.rv.md\n---\n\n1. [Badge] Both',
  });
  const html = out.get('both/index.html');
  assert.ok(html.includes('--tag-color:orange'));
});

test('page extends throws on missing target, cycle, and cross-origin ref', () => {
  assert.throws(() => buildFiles({
    'page.rv.md': '---\nextends: ./nope.rv.md\n---\n\n1. Page',
  }), /missing file/);

  assert.throws(() => buildFiles({
    'a.rv.md': '---\nextends: ./b.rv.md\n---\n\n1. A',
    'b.rv.md': '---\nextends: ./a.rv.md\n---\n\n1. B',
  }), /cyclic/);

  assert.throws(() => buildFiles({
    'page.rv.md': '---\nextends: https://example.com/base.rv.md\n---\n\n1. Page',
  }), /invalid or cross-origin/);
});

test('runtime loader resolves page extends and overrides directory index', async () => {
  const prevLocation = globalThis.location;
  const prevFetch = globalThis.fetch;
  const files = {
    '/_rvmark/sub/index.rv.md': '[FromIndex {color: red}]\n\n1. SubIndex',
    '/_rvmark/shared/base.rv.md': '[FromBase {color: green; href: ./doc.html}]\n\n1. Base',
    '/_rvmark/sub/page.rv.md': '---\nextends: ../shared/base.rv.md\n---\n\n1. [FromBase] [FromIndex] Page',
  };
  globalThis.location = { origin: 'https://test.local' };
  globalThis.fetch = async url => {
    const text = files[url];
    if (text === undefined) return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/plain' }), text: async () => text };
  };
  try {
    const { loadRvmarkFile, invalidateLoaderCaches } = await import('../out/envoy/loader.js');
    invalidateLoaderCaches('https://test.local');
    const rv = await loadRvmarkFile('https://test.local/_rvmark/sub/page.rv.md');
    const [fromBase, fromIndex] = rv.roots[0].tags;
    assert.equal(fromBase.def.get('color'), 'green');
    assert.equal(fromBase.def.get('href'), '/shared/doc.html');
    assert.equal(fromIndex.def.get('color'), undefined);
    assert.equal(rv.head.meta.has('extends'), false);
  } finally {
    globalThis.location = prevLocation;
    globalThis.fetch = prevFetch;
  }
});
