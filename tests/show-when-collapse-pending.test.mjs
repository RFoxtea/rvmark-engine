import { test } from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM shim for RenderNode / BaseTypeHandler / ToggleSet in Node.
function makeEl(tag) {
  const attrs = new Map();
  const classes = new Set();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    tabIndex: -1,
    children,
    parentElement: null,
    isConnected: false,
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (x, force) => {
        if (force === undefined) force = !classes.has(x);
        if (force) classes.add(x); else classes.delete(x);
        return force;
      },
      contains: (x) => classes.has(x),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    closest: () => null,
    appendChild: (c) => { c.parentElement = el; children.push(c); return c; },
    insertBefore: (c) => { c.parentElement = el; children.push(c); return c; },
    prepend: (c) => { c.parentElement = el; children.unshift(c); },
    after: () => {},
    remove: () => { el.parentElement = null; },
    set innerHTML(v) { if (v === '') children.length = 0; },
    get innerHTML() { return ''; },
  };
  return el;
}

globalThis.document = {
  createElement: (tag) => makeEl(tag),
  activeElement: null,
};
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  addEventListener: () => {},
  location: { href: 'http://test/' },
};
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.MutationObserver = class { observe() {} disconnect() {} };

const { RenderNode } = await import('../out/client/render-node.js');
const { BaseTypeHandler } = await import('../out/client/base-handler.js');
const { ToggleSet } = await import('../out/client/toggle-set.js');
const { StateFrame } = await import('../out/client/state.js');
const { Multimap } = await import('../out/shared/multimap.js');
const { parseAttrBlock } = await import('../out/shared/parser.js');
const { factoryRegister } = await import('../out/client/type-registry.js');
const { applyOnSpawn } = await import('../out/client/handler-utils.js');
await import('../out/types/text.declare.js');

function makeRvNode(label, attrStr = '', children = [], hasChildren = children.length > 0) {
  const attrs = attrStr ? parseAttrBlock(attrStr) : new Multimap();
  return {
    slug: label.toLowerCase().replace(/\s+/g, '-'),
    permalinkId: '',
    numbering: '',
    attrs,
    tags: [],
    label,
    bodyLines: [],
    children,
    hasChildren,
    address: { baseUrl: 'http://test', key: '' },
  };
}

class TestHandler extends BaseTypeHandler {
  constructor(rn) {
    super(rn, 'a');
    this.tog = document.createElement('span');
    this.toggles = new ToggleSet(rn, rn.rvNode.attrs, { alwaysOpen: false });
    applyOnSpawn(rn.rvNode.attrs, rn);
  }
  watch(kids) {
    this._unwatch = this.rn.watchChildren(kids, (now) => {
      this.setExpandable(now, this.tog, () => this.toggles.close());
    });
  }
  onDestroy() {
    this._unwatch?.();
  }
}

// Register a minimal 'text' factory so blastocyteFactory.create() works for child nodes.
factoryRegister('text', {
  create: (rn) => new TestHandler(rn),
});

test('collapsing via watchChildren during pending setChildren cancels mount and clears show-when slots', async () => {
  const rootState = new StateFrame();
  rootState.declare('b', '0');

  const hiddenChild = makeRvNode('child', 'show-when: &b == 0; on-spawn: set &b = 1');
  const tenDerdeNode = makeRvNode('Ten derde', '', [hiddenChild], true);

  const rn = new RenderNode(tenDerdeNode, rootState);
  const handler = new TestHandler(rn);
  rn.attachHandler(handler);

  // Initially watchChildren sees hiddenChild (&b == 0), so Ten derde is expandable & collapsed.
  handler.watch([hiddenChild]);
  assert.equal(rn.toggleable, true);
  assert.equal(rn.expanded, false);
  assert.equal(handler.content.getAttribute('aria-expanded'), 'false');

  // Begin expanding Ten derde (simulates expandNode -> setChildren([hiddenChild])).
  // During initSlot, hiddenChild's on-spawn sets &b = 1, which triggers watchChildren -> setExpandable(false).
  await rn.setChildren([hiddenChild]);
  // Flush microtasks/timers in case mount() was scheduled.
  await new Promise(r => setTimeout(r, 20));

  assert.equal(rootState.get('b'), '1');
  assert.equal(rn.toggleable, false);
  assert.equal(rn.expanded, false);
  assert.equal(handler.content.hasAttribute('aria-expanded'), false);
  assert.equal(rn.hasLiveChildren(), false);

  // Simulate Ten vierde collapsing (on-collapse: set &b = 0).
  // Ten derde becomes expandable again, must stay collapsed, and must NOT respawn hiddenChild.
  rootState.set('b', '0');
  assert.equal(rn.toggleable, true);
  assert.equal(rn.expanded, false);
  assert.equal(handler.content.getAttribute('aria-expanded'), 'false');
  assert.equal(rn.hasLiveChildren(), false);
  assert.equal(rootState.get('b'), '0');
});
