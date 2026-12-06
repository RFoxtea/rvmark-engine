/**
 * markdown.ts
 *
 * Renders a multiline Markdown body inside a node.
 * Body lines are collected by the parser from a following fenced code block.
 *
 * Supports the full CommonMark spec via marked.js, plus:
 *   - GFM tables
 *   - KaTeX math: $inline$ and $$display$$ (runtime; degrades to <pre> at build time)
 *
 * Exports:
 *   mdToHtml(text)        — runtime block markdown → HTML string
 *   staticMdToHtml(text)  — build-time block markdown → HTML string (no DOM, no KaTeX)
 *   mdInline(text)        — runtime inline markdown → HTML string
 *   staticMdInline(text)  — build-time inline markdown → HTML string
 */

import { splitSegments, findBlockEnd, unquoteValue, STATE_EVENT_ATTRS } from '../shared/parser.js';
import { Multimap } from '../shared/multimap.js';
import { KATEX_DEADLINE_MS } from './constants.js';
import { getPageContext } from './page-context.js';

// marked is loaded as a classic <script> before this module at runtime, and
// provided as a CJS import in the build. Access via globalThis so this file
// works in both contexts without a hard static import.
declare const DOMPurify: { sanitize(html: string, config?: Record<string, unknown>): string };
declare const katex: { renderToString(src: string, opts: Record<string, unknown>): string } | undefined;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const marked = (globalThis as any).marked as {
  Marked: new () => {
    use(opts: Record<string, unknown>): void;
    parse(src: string): string;
    parseInline(src: string): string;
  };
};

// ── Escape helper ──────────────────────────────────────────────────────────────

function mdEscHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Sanitizer ──────────────────────────────────────────────────────────────────

// Tag groups. The block and inline sanitizers differ only in whether the
// block-level tags are allowed — everything else is shared, so math/SVG support
// can't drift between the two lists (it did once: the KaTeX SVG group was added
// to the block list only, silently eating every radical in inline math).
const BLOCK_TAGS = [
  'p', 'hr', 'blockquote', 'pre', 'div',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
];

const INLINE_TAGS = [
  'a', 'strong', 'em', 'b', 'i', 'code', 'del', 's', 'sup', 'sub',
  'span', 'img', 'ruby', 'rt', 'rp', 'br',
];

const MATH_TAGS = [
  // KaTeX / MathML
  'math', 'mrow', 'mi', 'mo', 'mn', 'msup', 'msub', 'msubsup',
  'mfrac', 'msqrt', 'mroot', 'mtext', 'mspace', 'mover', 'munder',
  'munderover', 'mtable', 'mtr', 'mtd', 'mpadded', 'mphantom',
  'mstyle', 'semantics', 'annotation',
  // KaTeX SVG (radical sign, extensible arrows, etc.)
  'svg', 'path', 'line', 'rect', 'circle', 'g',
];

const SANITIZE_TAGS = [...BLOCK_TAGS, ...INLINE_TAGS, ...MATH_TAGS];

const SANITIZE_ATTRS = [
  'href', 'src', 'alt', 'title', 'class', 'id', 'draggable', 'loading', 'referrerpolicy',
  'colspan', 'rowspan', 'align',
  'target', 'rel',
  // MathML
  'mathvariant', 'mathsize', 'displaystyle', 'stretchy',
  'lspace', 'rspace', 'scriptlevel',
  // aria
  'aria-hidden', 'aria-selected', 'aria-label',
  'role', 'tabindex',
  // MathML annotation
  'encoding',
  // KaTeX SVG attributes
  'viewBox', 'preserveAspectRatio', 'd', 'width', 'height', 'x', 'y',
  'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r',
];

// KaTeX uses inline style for layout. Allow only numeric/unit CSS properties
// that KaTeX actually needs; strip anything that could be used for UI spoofing
// (position, display, z-index, background, etc.).
const SAFE_STYLE_PROPS = /^(height|width|min-width|max-width|vertical-align|top|bottom|left|right|padding(-left|-right|-top|-bottom)?|margin(-left|-right|-top|-bottom)?)$/;
const SAFE_STYLE_VALUE = /^-?[\d.]+(em|ex|px|rem|%|pt)?$/;
// `color` is the one non-numeric property let through, for the span `color` attribute.
const COLOR_ARGS = String.raw`[\w\s.,%/#+-]*`;
const SAFE_COLOR_VALUE = new RegExp(
  `^(#[0-9a-f]{3,8}|[a-z]+|(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark|var)\\(${COLOR_ARGS}(\\(${COLOR_ARGS}\\)${COLOR_ARGS})*\\))$`, 'i');

function sanitizeStyleAttr(value: string): string {
  return value.split(';')
    .map(decl => {
      const [prop, ...rest] = decl.split(':');
      if (!prop) return null;
      const p = prop.trim().toLowerCase();
      const v = rest.join(':').trim();
      if (SAFE_STYLE_PROPS.test(p) && SAFE_STYLE_VALUE.test(v)) return `${p}:${v}`;
      if (p === 'color' && SAFE_COLOR_VALUE.test(v)) return `${p}:${v}`;
      return null;
    })
    .filter(Boolean)
    .join(';');
}

function makeSanitizeConfig(tags: string[], attrs: string[]): Record<string, unknown> {
  return {
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: [...attrs, 'style'],
    ALLOW_DATA_ATTR: true,
    FORBID_ATTR: [],
    BEFORE_SANITIZE_ATTRS(node: Element) {
      if (node.hasAttribute?.('style')) {
        const clean = sanitizeStyleAttr(node.getAttribute('style')!);
        if (clean) node.setAttribute('style', clean);
        else node.removeAttribute('style');
      }
    },
  };
}

export function sanitizeMd(html: string): string {
  return DOMPurify.sanitize(html, makeSanitizeConfig(SANITIZE_TAGS, SANITIZE_ATTRS));
}

// Same as SANITIZE_TAGS minus BLOCK_TAGS: parseInline() output lands inside an
// existing element, so a block tag there could break out of its container.
const SANITIZE_INLINE_TAGS = [...INLINE_TAGS, ...MATH_TAGS];

function sanitizeMdInline(html: string): string {
  return DOMPurify.sanitize(html, makeSanitizeConfig(SANITIZE_INLINE_TAGS, SANITIZE_ATTRS));
}

// ── Math extensions ────────────────────────────────────────────────────────────

const mathBlockExtension = {
  name: 'mathBlock',
  level: 'block' as const,
  start(src: string) { return src.match(/^[ \t]*\$\$/m)?.index ?? -1; },
  tokenizer(src: string) {
    const m = src.match(/^[ \t]*\$\$((?:[^$]|\$(?!\$))+?)\$\$[ \t]*(?:\n|$)/);
    if (m) return { type: 'mathBlock', raw: m[0], math: m[1].trim() };
  },
  // renderer is overridden per-instance below
};

const mathInlineExtension = {
  name: 'mathInline',
  level: 'inline' as const,
  start(src: string) { return src.indexOf('$'); },
  tokenizer(src: string) {
    const d = src.match(/^\$\$([^$]+)\$\$/);
    if (d) return { type: 'mathInline', raw: d[0], math: d[1], display: true };
    const i = src.match(/^\$([^$\n]+)\$/);
    if (i) return { type: 'mathInline', raw: i[0], math: i[1], display: false };
  },
  // renderer is overridden per-instance below
};

// ── Per-parse span map ─────────────────────────────────────────────────────────
// walkTokens populates this during each parse call; callers read it immediately after.

let _currentSpanMap: Map<number, ParsedSpanAttrs> | null = null;
let _spanOrdinalWalk = 0;

/**
 * How a span's `img:` ref becomes a URL, for the duration of one parse.
 *
 * Synchronous, because marked's renderers are synchronous by contract: a
 * promise returned from a renderer is concatenated as `[object Promise]`.
 * A caller that must reach the origin resolves its refs BEFORE parsing and
 * passes the answers in — see `mdInlineWithSpansResolved`. Awaiting inside the
 * parse instead is what made two labels rendering in the same tick clobber
 * each other's span map.
 *
 * Null in a parse that does not resolve, where the ref renders as authored.
 */
let _urlResolver: ((url: string) => string | null) | null = null;

/** Link and image destinations a parse found that are resource refs. */
let _currentLinkRefs: Set<string> | null = null;

/** A path for the origin to resolve, as opposed to a URL, a fragment, or a protocol-relative address. */
function isResourceRef(ref: string | null | undefined): ref is string {
  return !!ref && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) && !ref.startsWith('#') && !ref.startsWith('//');
}

// ── Factory: build a configured Marked instance ────────────────────────────────

interface MarkedOpts {
  renderMathBlock: (src: string) => string;
  renderMathInline: (src: string, display: boolean) => string;
}

function makeMarked(opts: MarkedOpts) {
  const {
    renderMathBlock,
    renderMathInline,
  } = opts;

  const instance = new marked.Marked();

  instance.use({
    gfm: true,
    extensions: [
      Object.assign({}, mathBlockExtension, {
        renderer(token: { math: string }) { return renderMathBlock(token.math); },
      }),
      Object.assign({}, mathInlineExtension, {
        renderer(token: { math: string; display: boolean }) { return renderMathInline(token.math, token.display); },
      }),
      rvmarkSpanExtension,
    ],
    walkTokens(token: any) {
      if ((token.type === 'link' || token.type === 'image') && isResourceRef(token.href)) {
        _currentLinkRefs?.add(token.href);
        if (_urlResolver) token.href = _urlResolver(token.href) ?? token.href;
        return;
      }
      if (token.type !== 'rvmarkSpan' || !_currentSpanMap) return;
      const attrs = parseInlineSpanParams(token.rawParams);
      const rawIndex = attrs.get('index');
      let ordinal: number;
      if (rawIndex !== undefined && rawIndex !== '' && Number.isFinite(parseInt(rawIndex, 10))) {
        ordinal = parseInt(rawIndex, 10);
        if (ordinal > _spanOrdinalWalk) _spanOrdinalWalk = ordinal;
      } else {
        _spanOrdinalWalk++;
        ordinal = _spanOrdinalWalk;
      }
      token._rvmarkOrdinal = ordinal;
      _currentSpanMap.set(ordinal, attrs);
    },
    renderer: {
      link({ href, tokens }: { href: string | null; tokens: unknown[] }) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const text = (this as any).parser.parseInline(tokens);
        if (!href) return text;
        if (href.startsWith('#')) {
          return `<a href="${mdEscHtml(href)}">${text}</a>`;
        }
        const proto = (href.match(/^([a-zA-Z][a-zA-Z0-9+\-.]*):/) ?? [])[1]?.toLowerCase();
        if (proto && !['http', 'https', 'mailto'].includes(proto)) return text;
        return `<a href="${mdEscHtml(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
      },
    },
  });

  return instance;
}

// ── Inline span extension: [text]{key: val; ...} ──────────────────────────────

/**
 * A span's attribute block, parsed to the same Multimap every other rvmark attr
 * collection uses (see multimap.ts). Keys are canonical: the `=>` sigil
 * normalizes to `transclude` and a bare `let`/`set`/`remove` to `on-action`,
 * mirroring parseAttrBlock's sigil handling.
 *
 * Consumers ask `.has(k)` for flags and `.getAll(k)` for repeatable keys —
 * notably the `on-*` chains, where the previous one-field-per-key shape silently
 * dropped all but the last handler.
 */
export type ParsedSpanAttrs = Multimap;

// Bare `let`/`set`/`remove` on a span defaults to on-action: the mutation fires
// when the span is activated. (On a node, a bare `let` means on-spawn instead —
// a span has no spawn of its own, so there is nothing for it to hook.)
//
// An OPTION span re-files these to on-select once node attrs settle the span's
// kind — see retargetBareMutations in span-toggle.ts. The bare form is recorded
// under BARE_MUTATION_KEY so that pass can tell it from an explicitly written
// `on-action:`, which always means the action gesture and is never re-filed.
export const BARE_MUTATION_KEY = 'rvmark-bare-mutation';

// The span kinds that handle their own clicks and carry their own focus. Kept
// here, beside the code that stamps the classes, so the set has one definition:
// callers ask spanIsInteractive rather than re-writing the selector, and a new
// interactive kind is added in one place instead of found by grep.
export const INTERACTIVE_SPAN_CLASSES = {
  toggle:   'inline-toggle',
  option:   'inline-option',
  checkbox: 'inline-checkbox',
} as const;

export const INTERACTIVE_SPAN_SELECTOR =
  Object.values(INTERACTIVE_SPAN_CLASSES).map(c => `.${c}`).join(', ');

/** True when `el` is, or sits inside, a span that owns its own click gesture.
 *  Node-level wiring uses this to keep its hands off: focus-stealing or
 *  default-suppression on the node's behalf must never reach such a span. */
export function spanIsInteractive(el: HTMLElement | null): boolean {
  return !!el?.closest(INTERACTIVE_SPAN_SELECTOR);
}

export function parseInlineSpanParams(raw: string): ParsedSpanAttrs {
  const out = new Multimap();
  for (const part of splitSegments(raw)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('=>')) { out.append('transclude', trimmed.slice(2).trim()); continue; }
    if (/^(let|set|remove)\b/.test(trimmed)) {
      out.append('on-action', trimmed);
      out.append(BARE_MUTATION_KEY, trimmed);
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon === -1) out.append(trimmed, '');
    else out.append(trimmed.slice(0, colon).trim(), unquoteValue(trimmed.slice(colon + 1).trim()));
  }
  return out;
}

// The keys renderInlineSpan consumes itself; everything else becomes a data-*
// attribute. Listed here so a new behavioural key is added in one place.
//
// Built on first use, not at module scope: parser.ts reaches this module through
// inherited.ts → tags.ts, so STATE_EVENT_ATTRS is still uninitialized while this
// module is evaluating.
let _spanReserved: Set<string> | null = null;
function spanReserved(): Set<string> {
  return _spanReserved ??= new Set([
    'option', 'selected', 'index', 'transclude', 'slide', 'href', 'img', 'ruby',
    'class', 'style', 'color', 'role', 'show-when', 'toggle', 'dark-mode',
    ...STATE_EVENT_ATTRS,
  ]);
}

// Same class names the image nodetype uses (types/image.ts), so one rule in
// styles.css governs both an image node and an image span.
const SPAN_DARK_MODE_CLASSES: Record<string, string> = {
  invert:     'img-body--dark-invert',
  background: 'img-body--dark-background',
};

function renderInlineSpan(token: any, label: string): string {
  const attrs        = parseInlineSpanParams(token.rawParams);
  const ordinal: number = token._rvmarkOrdinal ?? 0;
  const classes: string[]   = [];
  const dataAttrs: string[] = [`data-rvmark-span="${ordinal}"`];

  let role:  string | null = attrs.get('role')  ?? null;
  const color = attrs.get('color');
  const style: string | null =
    [attrs.get('style'), color && `color:${color}`].filter(Boolean).join(';') || null;

  // Role is settled here only for spans whose kind their own attrs determine.
  // A bare `=> #ref` is a manual toggle, but node-level `{listbox}` may make it
  // an option — which this renderer cannot see — so the handler restamps
  // role/marker once node attrs are known.
  // See listbox-utils.spanIsSelectionDriven and the design note §1c.
  // An explicit {toggle} is tested first and wins: a bare `set` files under
  // on-action, so an option test that ran first would claim every checkbox
  // — `[x]{toggle; set &a}` — before the keyword the author actually wrote was
  // ever consulted. Same precedence spanIsSelectionDriven applies at the node
  // level: span-level {toggle} beats an inferred kind.
  if (attrs.has('toggle') && !attrs.has('transclude')) {
    // Targetless: a checkbox (§6). role/aria-checked are stamped at wiring
    // time by wireSpanCheckboxes, which owns its on/off state.
    classes.push(INTERACTIVE_SPAN_CLASSES.checkbox);
  } else if (attrs.has('option') || attrs.has('on-action') || (attrs.has('slide') && !attrs.has('transclude') && !attrs.has('toggle'))) {
    classes.push(INTERACTIVE_SPAN_CLASSES.option);
    role = 'option';
  } else if (attrs.has('transclude') || attrs.has('toggle')) {
    classes.push(INTERACTIVE_SPAN_CLASSES.toggle);
    // aria-expanded is added at wiring time — a span the node turns into an
    // option must not carry a disclosure role.
  }

  // A conditional span starts hidden and is revealed by wireSpanVisibility once
  // it has a state frame to read. Hiding here rather than after wiring is what
  // keeps a span that starts false from flashing on first paint; a span with no
  // live state (static build, sidepanel preview) simply stays hidden, matching how
  // an unmounted show-when node renders as absent.
  if (attrs.has('show-when')) classes.push('span-conditional-pending');
  // `dark-mode: invert | background` on an image span, matching the image
  // nodetype's attribute of the same name. The classes are the image node's, so
  // both forms are governed by one rule in styles.css.
  const darkMode = attrs.get('dark-mode');
  if (darkMode) {
    const darkClass = SPAN_DARK_MODE_CLASSES[darkMode];
    if (darkClass) classes.push(darkClass);
  }
  for (const c of attrs.getAll('class')) classes.push(...c.split(/\s+/).filter(Boolean));

  const reserved = spanReserved();
  for (const [k] of attrs.allEntries()) {
    if (reserved.has(k)) continue;
    if (k.startsWith('.')) {
      classes.push(k.slice(1));
    }
    // No fall-through: an unrecognised key is dropped. It used to become a
    // data-* attribute (and tabindex/aria-* went on directly), which meant no
    // span attribute could ever be wrong — a typo silently became inert markup.
    // ARIA and tab order on interactive spans are the engine's to set; an author
    // value fought the wiring that maintains them.
  }

  const cls       = classes.length     ? ` class="${classes.map(mdEscHtml).join(' ')}"` : '';
  const roleAt    = role               ? ` role="${mdEscHtml(role)}"` : '';
  const styleAt   = style              ? ` style="${mdEscHtml(style)}"` : '';
  const dataStr   = dataAttrs.length   ? ' ' + dataAttrs.join(' ')    : '';

  const img    = attrs.get('img');
  // Falls back to the authored ref when nothing resolved it (a parse with no
  // resolver, or an origin that will not serve it), which is what it rendered
  // as before it resolved at all.
  const imgSrc = img ? (_urlResolver?.(img) ?? img) : null;
  let content = imgSrc
    ? `<img src="${mdEscHtml(imgSrc)}" alt="${mdEscHtml(label)}" loading="lazy" draggable="false" referrerpolicy="no-referrer">`
    : label;
  const ruby = attrs.get('ruby');
  if (ruby) {
    content = `<ruby>${content}<rt>${mdEscHtml(ruby)}</rt></ruby>`;
  }

  const href = attrs.get('href');
  if (href) {
    const hrefAt = ` href="${mdEscHtml(_urlResolver?.(href) ?? href)}"`;
    return `<a${hrefAt} target="_blank" rel="noopener noreferrer"${roleAt}${cls}${styleAt}${dataStr}>${content}</a>`;
  }
  return `<span${roleAt}${cls}${styleAt}${dataStr}>${content}</span>`;
}

/**
 * Match `[label]{params}` where the label may itself contain spans.
 *
 * A regex cannot do this: `[^\]]*` stops at the first `]`, which is the inner
 * span's, so a nested span truncated the outer label and left its attribute
 * block as literal text. Scanning with a depth counter instead lets brackets
 * balance, so spans nest to any depth. Escaped brackets never affect depth.
 *
 * Returns the label, the raw params, and the full matched length, or null.
 */
function matchSpan(src: string): { label: string; params: string; len: number } | null {
  if (src[0] !== '[') return null;
  let depth = 0;
  let i = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) break; }
  }
  if (depth !== 0 || src[i] !== ']' || src[i + 1] !== '{') return null;
  const close = findBlockEnd(src, i + 2);
  if (close === -1) return null;
  return {
    label:  src.slice(1, i),
    params: src.slice(i + 2, close),
    len:    close + 1,
  };
}

const rvmarkSpanExtension = {
  name: 'rvmarkSpan',
  level: 'inline' as const,
  start(src: string) { return src.indexOf('['); },
  tokenizer(this: any, src: string) {
    const m = matchSpan(src);
    if (m) {
      const token: any = {
        type: 'rvmarkSpan',
        raw: src.slice(0, m.len),
        rawParams: m.params,
        tokens: [],
      };
      token.tokens = this.lexer.inlineTokens(m.label);
      return token;
    }
  },
  renderer(this: any, token: { tokens: unknown[]; rawParams: string }) {
    return renderInlineSpan(token, (this as any).parser.parseInline(token.tokens));
  },
};

// ── Math fallbacks (no KaTeX) ──────────────────────────────────────────────────

function mathBlockFallback(src: string): string         { return `<pre class="md-math-block">${mdEscHtml(src)}</pre>`; }
function mathInlineFallback(src: string, display: boolean): string {
  return display ? mathBlockFallback(src) : `<code>${mdEscHtml(src)}</code>`;
}

// ── Lazy KaTeX ─────────────────────────────────────────────────────────────────
//
// KaTeX is ~280KB of JS + CSS and most pages have no math, so it is not in the
// page template — it is fetched the first time a math token is actually parsed.
//
// Rendering is synchronous (katex.renderToString returns HTML inline), so the
// script must be present BEFORE the markdown that needs it renders. Callers
// therefore await ensureKatex() first. Block nodes declare `managesReady`, so
// the node simply does not mount until this resolves — and the MOUNT_SETTLE_MS
// race means a fast response never shows a placeholder at all. Nothing ever
// paints in fallback form and then upgrades, so there is no flash.
//
// The fallbacks above remain the path for the build (no DOM, no network) and for
// a failed load.

let _katexPromise: Promise<void> | null = null;

/** True once KaTeX is on the page — lets callers skip the await entirely. */
export function katexLoaded(): boolean {
  return typeof katex !== 'undefined';
}

/** Does this source contain anything the math tokenizers would pick up? */
export function hasMath(src: string): boolean {
  return src.includes('$');
}

/**
 * Rendered markup, prepared for the clipboard.
 *
 * KaTeX renders each formula twice — a .katex-mathml branch (MathML, plus the
 * original TeX in an <annotation>) for assistive tech, and a .katex-html branch
 * for sighted readers — and hides the former with CSS. The clipboard carries
 * markup without our stylesheet, so the paste target renders every branch and
 * the formula arrives three times over. Dropping the MathML leaves the visual
 * rendering alone.
 */
export function clipboardHtml(el: HTMLElement): string {
  if (!el.querySelector('.katex-mathml')) return el.innerHTML;
  const clone = el.cloneNode(true) as HTMLElement;
  for (const m of clone.querySelectorAll('.katex-mathml')) m.remove();
  return clone.innerHTML;
}

/**
 * Load KaTeX once, resolving when it is usable. Resolves immediately if already
 * present. NEVER rejects and never hangs: on error or timeout it resolves anyway,
 * and math then renders through the fallbacks above.
 *
 * The deadline is load-bearing. Callers defer mounting a node until this settles,
 * so a request that neither loads nor errors — an offline reader, a server
 * that black-holes rather than refusing — would otherwise leave that content
 * permanently invisible. Bounding the wait means the worst case is unstyled math,
 * never missing content. Same reasoning as TRANSCLUDE_DEADLINE_MS.
 */
export function ensureKatex(): Promise<void> {
  if (katexLoaded()) return Promise.resolve();
  if (_katexPromise) return _katexPromise;
  if (typeof document === 'undefined') return Promise.resolve(); // build-time

  _katexPromise = new Promise<void>(resolve => {
    let settled = false;
    const done = (warn?: string) => {
      if (settled) return;
      settled = true;
      if (warn) console.warn(`rvmark: ${warn}; math renders unstyled`);
      resolve();
    };

    const base = `${getPageContext().basePath}_vendor/katex/katex.min`;
    const css = document.createElement('link');
    css.rel  = 'stylesheet';
    css.href = `${base}.css`;
    document.head.appendChild(css);

    const js = document.createElement('script');
    js.src = `${base}.js`;
    js.onload  = () => done();
    js.onerror = () => done('KaTeX failed to load');
    document.head.appendChild(js);

    setTimeout(() => done('KaTeX timed out'), KATEX_DEADLINE_MS);
  });
  return _katexPromise;
}

// ── Lazy singleton instances ───────────────────────────────────────────────────

let _staticMarked: ReturnType<typeof makeMarked> | null = null;
function getStaticMarked() {
  if (!_staticMarked) {
    _staticMarked = makeMarked({
      renderMathBlock:  mathBlockFallback,
      renderMathInline: mathInlineFallback,
    });
  }
  return _staticMarked;
}

let _runtimeMarked: ReturnType<typeof makeMarked> | null = null;
function getRuntimeMarked() {
  if (!_runtimeMarked) {
    _runtimeMarked = makeMarked({
      renderMathBlock(src: string) {
        if (typeof katex !== 'undefined')
          return `<p class="md-math-block">${katex.renderToString(src, { displayMode: true, throwOnError: false })}</p>`;
        return mathBlockFallback(src);
      },
      renderMathInline(src: string, display: boolean) {
        if (typeof katex !== 'undefined')
          return katex.renderToString(src, { displayMode: display, throwOnError: false });
        return mathInlineFallback(src, display);
      },
    });
  }
  return _runtimeMarked;
}

// ── Public API ─────────────────────────────────────────────────────────────────

function withSpanMap<T>(
  fn: () => T,
  startOrdinal = 0,
  resolveUrl: ((url: string) => string | null) | null = null,
): { result: T; spanMap: Map<number, ParsedSpanAttrs>; endOrdinal: number; refs: string[] } {
  const spanMap = new Map<number, ParsedSpanAttrs>();
  const linkRefs = new Set<string>();
  _currentSpanMap  = spanMap;
  _currentLinkRefs = linkRefs;
  _spanOrdinalWalk = startOrdinal;
  _urlResolver     = resolveUrl;
  try {
    const result = fn();
    const refs = [...new Set([...collectSpanResourceRefs(spanMap), ...linkRefs])];
    return { result, spanMap, endOrdinal: _spanOrdinalWalk, refs };
  } finally {
    _currentSpanMap  = null;
    _currentLinkRefs = null;
    _urlResolver     = null;
  }
}

export function mdToHtml(text: string): string {
  return withSpanMap(() => sanitizeMd(getRuntimeMarked().parse(text))).result;
}

export function mdToHtmlWithSpans(text: string): { html: string; spanMap: Map<number, ParsedSpanAttrs> } {
  const { result, spanMap } = withSpanMap(() => sanitizeMd(getRuntimeMarked().parse(text)));
  return { html: result, spanMap };
}

/**
 * The block counterpart to `mdInlineWithSpansResolved`.
 *
 * Same two-pass shape: collect the `img:` refs a first parse finds, ask the
 * origin for their URLs, then parse again with the answers in hand. Without it
 * a block body's `img:` ref rendered exactly as authored — a relative path that
 * 404s, since the built asset lives under the origin's own layout — while the
 * identical ref in a label resolved correctly.
 */
export async function mdToHtmlWithSpansResolved(
  text: string,
  resolveRefs: (refs: string[]) => Promise<(string | null)[]>,
): Promise<{ html: string; spanMap: Map<number, ParsedSpanAttrs> }> {
  const { refs } = withSpanMap(() => sanitizeMd(getRuntimeMarked().parse(text)));
  let answers: (string | null)[];
  try { answers = await resolveRefs(refs); }
  catch { answers = refs.map(() => null); }
  const resolved = new Map(refs.map((ref, i) => [ref, answers[i] ?? null]));
  const { result, spanMap } = withSpanMap(
    () => sanitizeMd(getRuntimeMarked().parse(text)),
    0,
    (url) => resolved.get(url) ?? null,
  );
  return { html: result, spanMap };
}

/** Build-time block markdown with `img:` refs resolved. Synchronous, like `staticMdInlineResolved`. */
export function staticMdToHtmlResolved(
  text: string,
  resolveRefs: (refs: string[]) => (string | null)[],
): string {
  const { refs } = withSpanMap(() => getStaticMarked().parse(text));
  const answers = resolveRefs(refs);
  const resolved = new Map(refs.map((ref, i) => [ref, answers[i] ?? null] as const));
  return withSpanMap(
    () => getStaticMarked().parse(text),
    0,
    (url) => resolved.get(url) ?? null,
  ).result;
}

export function staticMdToHtml(text: string): string {
  return withSpanMap(() => getStaticMarked().parse(text)).result;
}

export function mdInline(text: string): string {
  return withSpanMap(() =>
    sanitizeMdInline(getRuntimeMarked().parseInline(text))).result;
}

export function mdInlineWithSpans(
  text: string,
): { html: string; spanMap: Map<number, ParsedSpanAttrs> } {
  const { result, spanMap } = withSpanMap(
    () => sanitizeMdInline(getRuntimeMarked().parseInline(text) as string),
  );
  return { html: result, spanMap };
}

/**
 * The span attrs whose value is a resource ref rather than a literal — the
 * things an origin resolves. One list, because a parse that resolves refs and
 * a caller that collects them must agree on what a ref is; adding a kind is
 * adding a line here.
 */
export const SPAN_RESOURCE_KEYS = ['img', 'href'] as const;

/** Every resource ref the spans of one parse carry, deduplicated. */
export function collectSpanResourceRefs(spanMap: Map<number, ParsedSpanAttrs>): string[] {
  const refs = new Set<string>();
  for (const attrs of spanMap.values()) {
    for (const key of SPAN_RESOURCE_KEYS) {
      for (const v of attrs.getAll(key)) if (isResourceRef(v)) refs.add(v);
    }
  }
  return [...refs];
}

/**
 * `mdInlineWithSpans` for a label whose resource refs should resolve.
 *
 * Two synchronous parses with the asking in between, rather than one parse that
 * awaits: marked's renderers are synchronous by contract, and the parser's
 * module state cannot survive an await — two labels rendering in the same tick
 * would clobber each other's span map, which is what ordinal 0 on every span
 * meant. The two passes cannot disagree about what to resolve: a ref is an
 * opaque string in a span's attrs, and what comes back only ever lands in an
 * attribute of the emitted element, never in what gets tokenized.
 *
 * `resolveRefs` takes the label's refs together and answers positionally — one
 * query for the label, not one per ref. A ref it answers `null` for stays as
 * authored and fails like any dead URL in HTML, per ref, so one dead ref does
 * not unresolve its neighbours.
 */
export async function mdInlineWithSpansResolved(
  text: string,
  resolveRefs: (refs: string[]) => Promise<(string | null)[]>,
): Promise<{ html: string; spanMap: Map<number, ParsedSpanAttrs> }> {
  const { refs } = withSpanMap(() => sanitizeMdInline(getRuntimeMarked().parseInline(text) as string));
  let answers: (string | null)[];
  try { answers = await resolveRefs(refs); }
  catch { answers = refs.map(() => null); }
  return mdInlineWithSpansUsing(text, new Map(refs.map((ref, i) => [ref, answers[i] ?? null])));
}

/** The resolved half of the pair, for a caller that already holds the answers. */
export function mdInlineWithSpansUsing(
  text: string,
  resolved: Map<string, string | null>,
): { html: string; spanMap: Map<number, ParsedSpanAttrs> } {
  const { result, spanMap } = withSpanMap(
    () => sanitizeMdInline(getRuntimeMarked().parseInline(text)),
    0,
    (url) => resolved.get(url) ?? null,
  );
  return { html: result, spanMap };
}

// Like mdInlineWithSpans but continues ordinal numbering from a previous call.
// Returns the next startOrdinal to pass to subsequent calls, and merges into the
// provided spanMap in place.
export function mdInlineWithSpansContinued(
  text: string,
  spanMap: Map<number, ParsedSpanAttrs>,
  startOrdinal: number,
): { html: string; nextOrdinal: number } {
  const { result, spanMap: partial, endOrdinal } = withSpanMap(
    () => sanitizeMdInline(getRuntimeMarked().parseInline(text) as string),
    startOrdinal,
  );
  for (const [k, v] of partial) spanMap.set(k, v);
  return { html: result, nextOrdinal: endOrdinal };
}

/**
 * The resolved half of `mdInlineWithSpansContinued`, for a caller that already
 * holds the answers.
 *
 * A table row renders every cell into one shared span map, so its refs are
 * collected across the whole row and resolved once — see the two-pass shape in
 * `mdInlineWithSpansResolved`. Without this a cell's `img:` rendered as
 * authored and 404ed, while the same ref in a text label resolved.
 */
export function mdInlineWithSpansContinuedUsing(
  text: string,
  spanMap: Map<number, ParsedSpanAttrs>,
  startOrdinal: number,
  resolved: Map<string, string | null>,
): { html: string; nextOrdinal: number } {
  const { result, spanMap: partial, endOrdinal } = withSpanMap(
    () => sanitizeMdInline(getRuntimeMarked().parseInline(text) as string),
    startOrdinal,
    (url) => resolved.get(url) ?? null,
  );
  for (const [k, v] of partial) spanMap.set(k, v);
  return { html: result, nextOrdinal: endOrdinal };
}

/** The resource refs a set of inline sources carries, in first-seen order. */
export function collectInlineRefs(texts: string[]): string[] {
  const refs = new Set<string>();
  for (const t of texts) {
    for (const r of withSpanMap(() => getRuntimeMarked().parseInline(t)).refs) refs.add(r);
  }
  return [...refs];
}

/**
 * `staticMdInline` for the builder, which resolves synchronously: it is the
 * origin's Node-side half, with the store in hand and no wire between them.
 * Same two-pass shape as the client's, minus the awaiting.
 */
export function staticMdInlineResolved(
  text: string,
  resolveRefs: (refs: string[]) => (string | null)[],
): string {
  const { refs } = withSpanMap(() => getStaticMarked().parseInline(text));
  const answers = resolveRefs(refs);
  const resolved = new Map(refs.map((ref, i) => [ref, answers[i] ?? null] as const));
  return withSpanMap(
    () => getStaticMarked().parseInline(text),
    0,
    (url) => resolved.get(url) ?? null,
  ).result;
}

export function staticMdInline(text: string): string {
  return withSpanMap(() =>
    getStaticMarked().parseInline(text)).result;
}
