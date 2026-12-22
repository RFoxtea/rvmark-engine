/**
 * parser.ts
 *
 * Parses rvmark source text into a document tree.
 * Completely type-agnostic: the parser does not know or care what nodetypes
 * exist. It only extracts structure (numbering, attrs, label, bodyLines).
 *
 * The one parser-level convention for body lines is the fenced code block
 * (``` or ~~~) placed immediately below the node line. It is captured into
 * bodyLines unconditionally — for any node, regardless of label or type. The
 * parser makes no judgment about whether the body is wanted; it just records
 * what is in the source. The matching closing fence ends the body. Whether
 * anything consumes bodyLines is left entirely to the type handler; a handler
 * that ignores it simply drops the body.
 *
 * Sigil syntax is normalized to canonical alphanumeric keys on parse:
 *   #value   → id
 *   = value  → type
 *   => value → transclude
 *   .value   → class
 *   let …    → on-spawn
 *   set …    → on-action
 *
 * State mutation and visibility are keyword-driven, not sigil-driven:
 *   {let &x = "1"}            declare, at spawn
 *   {set &x = "2"}            assign, on action
 *   {on-expand: let &x = "1"} any event attr takes the same grammar
 *   {show-when: &x == "1"}    visibility is always the explicit attribute
 *
 * Exports:
 *   parse(src)            → { meta, roots, nodeMap }
 */

import { Multimap } from './multimap.js';
import { seedBag, deriveBag, type InheritedBag } from './inherited.js';
import { splitFrontmatter, readFrontmatter } from './frontmatter.js';
import { parseAttrBlock, findBlockEnd } from './attr-parser.js';

export { splitSegments, parseShowWhen, parseShowWhenExpr, evalShowWhen, parseStateEntries, parseAttrBlock, findBlockEnd, unquoteValue, quoteValue } from './attr-parser.js';
export type { StateEntry, StateCondition, ShowWhenExpr } from './attr-parser.js';

export type TagProps = Multimap;
export type NodeAttrs = Multimap;
/** A node's attrs with its tags' `node.*` overrides already merged in. */
export type ResolvedAttrs = NodeAttrs;
/**
 * A tag definition: the attributes it declares, and the file that declared them.
 *
 * The file matters because tag defs INHERIT — a def written in a root
 * index.rvmark is applied to nodes throughout the tree — and some of those
 * attributes are addresses. `{node.bullet: ./icons/x.svg}` written in the root
 * names the root's icons, in every file that uses the tag, and a def that has
 * forgotten where it came from cannot say so.
 *
 * `declaredIn` is optional because a def read straight off the file that wrote
 * it needs no record: that file is what a reader would use anyway. It is set by
 * whoever merges defs down the index.rvmark chain — the step where the writing
 * file would otherwise be lost.
 */
export class TagDef {
  readonly props:      TagProps;
  readonly declaredIn?: string;

  constructor(props: TagProps, declaredIn?: string) {
    this.props = props;
    this.declaredIn = declaredIn;
  }

  /** The same def, recorded as having been declared in `address`. */
  withSource(address: string): TagDef {
    return new TagDef(this.props, address);
  }

  // Reading a def is reading its props; these save every call site an unwrap.
  get(key: string):    string | undefined { return this.props.get(key); }
  getAll(key: string): string[]           { return this.props.getAll(key); }
  has(key: string):    boolean            { return this.props.has(key); }
  allEntries():        Array<[string, string]> { return this.props.allEntries(); }
}
export type FileMeta = Multimap;

export interface Tag {
  name: string;
  props: TagProps;
}

export interface OriginDef {
  /** The site, then its mirrors, in the order they are tried. */
  urls: string[];
}

export interface Head {
  meta:    FileMeta;
  // The YAML text `meta` was read from, kept so stringify can edit it in place.
  frontmatter?: string;
  tagDefs: Record<string, TagDef>;
  origins: Record<string, OriginDef>;
}

const SIGIL_NAME_RE = /^@[a-z][a-z0-9-]*$/;

// Raw node as produced by parse() — no inherited meta resolved.
export interface SourceNode {
  slug:       string;
  permalinkId: string;
  numbering:  string;
  auto?:      boolean;  // true if sourced from a '-'/'*' bullet rather than an explicit ordinal
  attrs:      NodeAttrs;
  tags:       Tag[];
  label:      string;
  bodyLines:  string[];
  children:   SourceNode[];
  line?:      number;
}

// Resolved node — SourceNode with its inherited properties fully computed.
//
// `meta` and `searchable` are inherited properties: resolved once, down the
// source tree, at parse time. They are registered in inherited.ts and threaded
// by resolveFile; see that file for why inheritance lives there and not in a
// walk over rendered ancestors.
// Deliberately NOT `extends SourceNode`. A served node's `attrs` and `tags` are
// RESOLVED, not authored — `attrs` has its tags' `node.*` overrides merged in,
// and `tags` carry their looked-up definitions rather than their inline props.
// They occupy the authored fields' names rather than sitting beside them: a
// reader has no use for the authored form and no way to resolve it, so there is
// nothing for a second view to be a view OF. `tags` is the field that cannot be
// narrowed under an extends, and the incompatibility is the type system stating
// the same thing.
export interface RvNode {
  slug:        string;
  permalinkId: string;
  numbering:   string;
  auto?:       boolean;
  label:       string;
  bodyLines:   string[];

  meta:       Record<string, unknown>;
  children:   RvNode[];
  searchable: boolean;
  sidepanel:    import('./inherited.js').SidepanelScope | null;

  attrs:      NodeAttrs;
  tags:       ResolvedTag[];

  /** This node's own address. `key` is opaque — hand it back, never read it. */
  address:    { baseUrl: string; key: string };

  /**
   * The address of the document this node came from, for the permalink and the
   * static-view link. An origin with no document-shaped storage answers with
   * the node's own.
   */
  pageAddress: string;

  /**
   * Opaque scope token, minted by the origin. Equal means "same authoring
   * scope"; the client raises a state barrier when a child's differs from its
   * host's. Origin-side nodes carry their document's address, which reproduces
   * what comparing `pageAddress` did before the client stopped modelling files.
   */
  stateScope: string;

  /**
   * Whether this node has children to fetch. Known without fetching them, so a
   * collapsed row can draw its toggle without a round trip. `children` is what
   * arrived; this is what exists.
   */
  hasChildren: boolean;
}

/** One tag as it renders: props merged, dot-rule applied, definition resolved. */
/**
 * A tag as it reaches a reader: the name, and the props it resolved to.
 *
 * `def` is TagProps, not TagDef — a resolved tag has already been read against
 * the document that holds it, so where the definition was written is spent and
 * has no business crossing the wire.
 */
export interface ResolvedTag {
  name: string;
  def:  TagProps;
}

/**
 * The resolved half of a node — what an origin works out that a reader cannot.
 * Stamped on at serve time, origin-side and nowhere else. There is no client
 * counterpart: a node is transformed and served in one step, with the document
 * in hand, so nothing on the far side of the wire ever has to be re-resolved.
 */
export interface Reserved {
  attrs:       NodeAttrs;
  tags:        ResolvedTag[];
  address:     { baseUrl: string; key: string };
  pageAddress: string;
  stateScope:  string;
}

export interface SourceFile {
  head:    Head;
  roots:   SourceNode[];
  nodeMap: Record<string, SourceNode>;
}

// The state-event attribute names live in node-types.ts, with the rest of the
// attribute vocabulary; re-exported here where the grammar that reads them is.
export { STATE_EVENT_ATTRS } from './node-types.js';

/**
 * Join a head construct that wraps across lines, starting at `lines[i]`.
 *
 * The head's three constructs — the meta block, a tag def, an origin def — are
 * each one `{…}` and were each matched against a single line. A root header
 * accumulates every inherited key, so it outgrows one line; this lets it wrap.
 *
 * Returns the joined text and the index just past it, or null if `lines[i]` does
 * not open a brace at all (which is how the caller tells "not this construct"
 * from "this construct, spanning lines").
 *
 * Braces are counted rather than stopped at the first `}`, so a value containing
 * one survives. An unclosed brace runs to EOF and throws there: a `{` that never
 * closes is never valid, and silently dropping the header is how this went
 * unnoticed — the lines simply fell through to the node collector, which did not
 * match them either.
 */
/**
 * Split `{a} {b}` into the contents of each top-level block. Braces inside
 * double-quoted values do not count. Null if anything but whitespace sits
 * between or around the blocks, or a brace is unbalanced.
 */
function braceBlocks(str: string): string[] | null {
  const out: string[] = [];
  let depth = 0, start = -1, quoted = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"' && depth > 0) quoted = true;
    else if (c === '{') { if (depth++ === 0) start = i + 1; }
    else if (c === '}') {
      if (depth === 0) return null;
      if (--depth === 0) out.push(str.slice(start, i));
    }
    else if (depth === 0 && !/\s/.test(c)) return null;
  }
  return depth === 0 && out.length ? out : null;
}

export function joinBraced(lines: string[], i: number): { text: string; next: number } | null {
  if (!lines[i].trimStart().startsWith('{') && !/^\s*(?:\[|@)/.test(lines[i])) return null;
  let depth = 0;
  let seen = false;
  let inStr = false;
  const parts: string[] = [];
  for (let j = i; j < lines.length; j++) {
    const line = lines[j];
    for (let k = 0; k < line.length; k++) {
      const ch = line[k];
      if (inStr) {
        if (ch === '\\' && (line[k + 1] === '"' || line[k + 1] === '\\')) k++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"' && depth > 0) inStr = true;
      else if (ch === '{') { depth++; seen = true; }
      else if (ch === '}') depth--;
    }
    parts.push(lines[j].trim());
    if (seen && depth <= 0) return { text: parts.join(' '), next: j + 1 };
  }
  if (seen) {
    throw new Error(`rvmark: unclosed '{' in document head, opened on line ${i + 1}: ${lines[i].trim()}`);
  }
  return null;
}

export function parse(src: string): SourceFile {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  let meta: FileMeta = new Multimap();
  const nodeMap: Record<string, SourceNode> = {};
  let i = 0;

  // ── 1. Document metadata and tag definitions at top ───────────────────────
  // Frontmatter, or the edition-1 `{…}` meta block — never both.
  const fm = splitFrontmatter(lines);
  if (fm) {
    meta = readFrontmatter(fm.yaml);
    i = fm.next;
  }
  while (i < lines.length && lines[i].trim() === '') i++;
  if (i < lines.length) {
    const joined = joinBraced(lines, i);
    const metaM = joined?.text.match(/^\{(.*)\}$/s);
    if (joined && metaM) {
      if (fm) throw new Error(`rvmark: a file has frontmatter or a '{…}' meta block, not both`);
      meta = parseAttrBlock(metaM[1]);
      i = joined.next;
    }
  }

  // Tag definitions and origin definitions, alternating freely:
  //   [TagName {…}]              — tag def
  //   @sigil-name {…}            — origin def
  const tagDefs: Record<string, TagDef> = {};
  const origins: Record<string, OriginDef> = {};
  while (i < lines.length) {
    if (lines[i].trim() === '') { i++; continue; }
    const joined = joinBraced(lines, i);
    if (!joined) break;
    const tl = joined.text;
    const tagDefM = tl.match(/^\[([^\]{]*)\{(.*)\}\s*\]$/s);
    if (tagDefM) {
      tagDefs[tagDefM[1].trim()] = new TagDef(parseAttrBlock(tagDefM[2]));
      i = joined.next;
      continue;
    }
    const originM = tl.match(/^(@[^\s{]+)\s*(\{.*\})\s*$/s);
    const blocks  = originM ? braceBlocks(originM[2]) : null;
    if (originM && blocks) {
      const name = originM[1];
      if (!SIGIL_NAME_RE.test(name)) {
        throw new Error(`rvmark: invalid origin sigil name '${name}' — must match ${SIGIL_NAME_RE}`);
      }
      const attrBlocks = blocks.map(parseAttrBlock);
      if (attrBlocks.some(a => a.has('fallback'))) {
        throw new Error(`rvmark: origin '${name}' uses 'fallback', which is not supported; list mirrors as further {url: …} blocks`);
      }
      const urls = attrBlocks.map(a => a.get('url'));
      if (urls.some(u => !u)) throw new Error(`rvmark: origin '${name}' has a block without a 'url' field`);
      origins[name] = { urls: urls as string[] };
      i = joined.next;
      continue;
    }
    break;
  }
  // ── 2. Collect raw node records ──
  // New syntax: <indent><ordinal>. <rest>
  //   indent   — any consistent whitespace; depth determined by an indent stack
  //   ordinal  — any alphanumeric string, or '-' / '*' (auto-numbered bullets)
  interface ParseRawNode {
    depth: number;
    ordinal: string;   // raw ordinal literal; '-' / '*' for auto-numbered bullets
    auto: boolean;     // true if ordinal was a '-' / '*' bullet (number assigned later)
    attrs: NodeAttrs;
    tags: Tag[];
    label: string;
    bodyLines: string[];
    line: number;
  }
  const sourceNodes: ParseRawNode[] = [];
  // Indent stack: array of indent strings seen so far (index 0 = root = "")
  const indentStack: string[] = [''];
  while (i < lines.length) {
    const l = lines[i];
    const m = l.match(/^([ \t]*)(?:([a-zA-Z0-9]+)\.|([-*]))\s+(.*)$/);
    if (m) {
      const indent = m[1];
      const ordinal = m[2] || m[3];

      // Resolve depth from indent stack
      let depth: number;
      const existing = indentStack.indexOf(indent);
      if (existing !== -1) {
        // Pop back to this level
        depth = existing + 1;
        indentStack.length = existing + 1;
      } else {
        // New deeper level
        indentStack.push(indent);
        depth = indentStack.length;
      }

      // Auto-numbered bullets ('-' / '*') are not numbered here: their number
      // depends on their explicit-integer siblings, which are only known once the
      // tree is built. Flag them now; assignOrdinals resolves the number below.
      const auto = ordinal === '-' || ordinal === '*';

      const { attrs, tags, label } = extractAttrs(m[4]);
      const node: ParseRawNode = { depth, ordinal, auto, attrs, tags, label, bodyLines: [], line: i + 1 };
      sourceNodes.push(node);
      i++;
      // Collect a multiline body delimited by a fenced code block (```+ or ~~~+),
      // if the first non-blank line after the node opens one. Body collection ends
      // at the matching closing fence. The fence lines themselves are stripped;
      // only the content between them is stored in bodyLines.
      //
      // Captured UNCONDITIONALLY — for any node, label or no label, type or no
      // type. The RvNode just records what's in the source; it makes no
      // judgment about whether the body is "wanted". Whether anything consumes
      // bodyLines is a downstream decision for the type handler (a handler that
      // ignores it simply drops the body). A node may carry both a label and a
      // body; handlers that treat them as mutually exclusive (e.g. positional-value
      // types like image/iframe, where the label is the value) just ignore the body.
      {
        // Peek ahead for the opening fence, skipping blank lines
        let j = i;
        while (j < lines.length && lines[j].trim() === '') j++;
        const firstLine = j < lines.length ? lines[j] : '';
        const fenceM = firstLine.match(/^([ \t]*)((`{3,}|~{3,}))/);
        if (fenceM) {
          const fenceChar  = fenceM[3][0]; // '`' or '~'
          const fenceLen   = fenceM[3].length;
          const fenceIndent = fenceM[1];
          i = j + 1; // skip opening fence line
          while (i < lines.length) {
            const tl = lines[i];
            // Closing fence: same char, at least as many, only whitespace after
            const closeM = tl.match(/^([ \t]*)(`{3,}|~{3,})\s*$/);
            if (closeM && closeM[2][0] === fenceChar && closeM[2].length >= fenceLen
                && closeM[1] === fenceIndent) {
              i++; break;
            }
            // Strip the list-item indent from body lines
            const stripped = tl.startsWith(fenceIndent) ? tl.slice(fenceIndent.length) : tl;
            node.bodyLines.push(stripped);
            i++;
          }
        }
      }
    } else {
      // Non-node line: append non-empty lines to the previous node's label
      // so continuation text isn't silently lost.
      if (lines[i].trim() !== '' && sourceNodes.length > 0) {
        const prev = sourceNodes[sourceNodes.length - 1];
        prev.label = prev.label + '\n' + lines[i].trimStart();
      }
      i++;
    }
  }

  // ── 3. Build tree ──
  const roots: SourceNode[] = [];
  const stack: Array<{ depth: number; node: SourceNode }> = [];

  // Build the tree structure only. Ordinals — and the slug/permalinkId derived
  // from them — are assigned afterwards in assignOrdinals, because an auto-numbered
  // bullet's number depends on its siblings, known only once the group is complete.
  // (auto-ness is carried on node.auto, which assignOrdinals reads directly.)
  for (const praw of sourceNodes) {
    const depth = praw.depth;

    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();

    const node: SourceNode = {
      slug: '',
      permalinkId: '',
      numbering: praw.ordinal,   // raw literal for now; finalised in assignOrdinals
      auto: praw.auto,
      attrs: praw.attrs,
      tags: praw.tags,
      label: praw.label,
      bodyLines: praw.bodyLines,
      children: [],
      line: praw.line,
    };
    if (stack.length) {
      stack[stack.length - 1].node.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push({ depth, node });
  }

  // Finalise ordinals + slug/permalinkId across the whole tree, populating
  // nodeMap. Shared with hand-built trees via the exported assignOrdinals below;
  // here the raw literals set above (and node.auto) are the input.
  assignOrdinals(roots, nodeMap);

  const head: Head = { meta, tagDefs, origins, ...(fm ? { frontmatter: fm.yaml } : {}) };
  return { head, roots, nodeMap };
}

/**
 * Finalise a SourceNode tree in place: assign each node its `numbering`, `slug`,
 * and `permalinkId`, and (if a map is passed) index it by slug in `nodeMap`.
 *
 * This is the sibling-aware ordinal pass that `parse()` runs as its last step,
 * exported so scripts that build a tree by hand (see `builder.ts`) finalise it
 * through the exact same logic rather than reimplementing it — the guarantee
 * being that a built tree numbers identically to a parsed one.
 *
 * Rules (unchanged from the in-parser version):
 *   - Auto-numbered nodes (`node.auto === true`) continue from the largest
 *     explicit-integer ordinal among their siblings (0 if none), taking the next
 *     integer each in array order, so they never collide with explicit ordinals.
 *   - An explicit `numbering` is kept verbatim (it may be non-integer, e.g. 'd',
 *     or a zero-padded '02', or deliberately out of order — all preserved).
 *   - `slug`/`permalinkId` derive from an `id` attr when present, else the
 *     ordinal; permalinkId chains through the parent's for stability.
 *
 * Runs top-down: a node's permalinkId feeds its children's. Idempotent for a
 * fully-explicit tree; safe to re-run after mutating the tree.
 */
/**
 * Whether a node claims its slug as a name in a file's nodeMap.
 *
 * Only a DECLARED id does. `#11` means "the node whose id is 11" — never "the
 * 11th node", which is not a name the node asked for. An ordinal is meaningful
 * only among siblings (that scope is carried by permalinkId and numbering), so
 * indexing bare ordinals in a flat per-file map lets an unlabelled node squat
 * on a declared id's name. Euclid surfaced it: {#11} (Proposition 11) lost to
 * `hr` separators falling on ordinal 11 inside later proofs, and citations to
 * it expanded to nothing.
 *
 * Ordinal-only nodes stay reachable by compound path (`43-proof.11`) and by the
 * root-ordinal form (`.11`) through resolveSlugInFile's anchor and root walks,
 * which resolve by numbering rather than by this map.
 *
 * There are two nodeMaps — assignOrdinals builds the SourceNode one at parse/build
 * time, resolveFile the RvNode one the RUNTIME resolves refs against. They
 * index different types over different tree shapes, so both must exist; this
 * predicate is what keeps their naming policy from drifting apart. It drifting
 * is exactly how `#11` stayed broken in the browser after the build-time map
 * was fixed.
 */
function claimsNodeMapName(n: { attrs: Multimap }): boolean {
  // `{#}` declares an id attribute whose value is the empty string. That is not
  // a name: indexed, it squats on '' and captures the leading-dot root-ordinal
  // form (`.1` splits to ['', '1'], so its first segment looks it up).
  return !!n.attrs.get('id');
}

export function assignOrdinals(
  siblings: SourceNode[],
  nodeMap?: Record<string, SourceNode>,
  parentId: string | null = null,
): void {
  let maxInt = 0;
  for (const n of siblings) {
    if (!n.auto && /^\d+$/.test(n.numbering)) {
      const v = parseInt(n.numbering, 10);
      if (v > maxInt) maxInt = v;
    }
  }
  let next = maxInt + 1;
  for (const n of siblings) {
    const ordinal = n.auto ? String(next++) : n.numbering;
    const idAttr = n.attrs.get('id');
    n.numbering   = ordinal;
    n.slug        = idAttr ?? ordinal;
    n.permalinkId = idAttr ?? (parentId ? `${parentId}.${ordinal}` : `.${ordinal}`);
    if (nodeMap && claimsNodeMapName(n)) nodeMap[n.slug] = n;
    assignOrdinals(n.children, nodeMap, n.permalinkId);
  }
}

// ── resolveFile ───────────────────────────────────────────────────────────────
// Second pass: merge inheritedHead into a SourceFile, producing SourceNodes with
// every inherited property resolved (see inherited.ts).
export function resolveFile(sourceFile: SourceFile, inheritedHead: Head): {
  head:    Head;
  roots:   RvNode[];
  nodeMap: Record<string, RvNode>;
} {
  const resolvedTagDefs: Record<string, TagDef> = { ...inheritedHead.tagDefs, ...sourceFile.head.tagDefs };
  const resolvedOrigins: Record<string, OriginDef> = { ...inheritedHead.origins, ...sourceFile.head.origins };
  const fileMeta: FileMeta = new Multimap(inheritedHead.meta.allEntries());
  for (const [k, v] of sourceFile.head.meta.allEntries()) {
    if (k !== 'extends') fileMeta.append(k, v);
  }
  const head: Head = { meta: fileMeta, tagDefs: resolvedTagDefs, origins: resolvedOrigins };
  const nodeMap: Record<string, RvNode> = {};

  // The parser knows only that inherited properties exist, seed from the head,
  // and derive top-down. What they mean lives in inherited.ts.
  function resolveNode(raw: SourceNode, parentBag: InheritedBag): RvNode {
    const bag  = deriveBag(parentBag, raw, resolvedTagDefs);
    const node = { ...raw, ...bag, children: [] } as unknown as RvNode;
    if (claimsNodeMapName(node)) nodeMap[node.slug] = node;
    node.children = raw.children.map(c => resolveNode(c, bag));
    // Derived, not authored: origin-side the subtree is right there, and
    // `hasChildren` is the one part of it that crosses to a client.
    node.hasChildren = node.children.length > 0;
    return node;
  }

  const roots = sourceFile.roots.map(r => resolveNode(r, seedBag(head)));
  return { head, roots, nodeMap };
}

/**
 * Extract {attrs} block, [Tag] tokens, and label from a raw node line tail.
 *
 * Syntax:  {attrs} [Tag1] [Tag2 {color: red}] Label text
 *
 * The {attrs} block and any [Tag] tokens are all optional.
 * [Tag] tokens must not be immediately followed by '(' to avoid
 * conflicting with inline Markdown link syntax [text](url).
 *
 * Sigil syntax is normalized to canonical keys:
 *   #value → id, = value → type, => value → transclude, .value → class,
 *   let … → on-spawn, set … → on-action
 *
 * A [Tag] name may be followed by an optional {key: val; …} block that sets or
 * overrides properties for that tag on this node only (inline tag props).
 * Tags are returned in a separate `tags` array as `{ name, props }` objects,
 * where `props` is always a plain object (empty for bare tags).
 * The renderer merges inline props over the registry definition.
 */
function extractAttrs(str: string): { attrs: NodeAttrs; tags: Tag[]; label: string } {
  let attrs: NodeAttrs = new Multimap();
  let rest = str.trimStart();

  if (rest.startsWith('{')) {
    const end = findBlockEnd(rest, 1);
    if (end !== -1) {
      attrs = parseAttrBlock(rest.slice(1, end));
      rest = rest.slice(end + 1).trimStart();
    }
  }

  const tags: Tag[] = [];
  while (true) {
    const tagOpenM = rest.match(/^\[([^\]\[{]*)\{/);
    const tagEnd = tagOpenM ? findBlockEnd(rest, tagOpenM[0].length) : -1;
    const tagCloseM = tagEnd !== -1 ? rest.slice(tagEnd + 1).match(/^\s*\]\s*(.*)/s) : null;
    if (tagOpenM && tagCloseM) {
      tags.push({ name: tagOpenM[1].trim(), props: parseAttrBlock(rest.slice(tagOpenM[0].length, tagEnd)) });
      rest = tagCloseM[1];
      continue;
    }
    // [Tag] — bare tag (must not be followed by '(' or '{' to avoid markdown link/span syntax)
    // Also disallow '[' inside the name so markdown links with nested brackets aren't consumed.
    const tagM = rest.match(/^\[([^\]\[]*)\](?!\()(?!\{)\s*(.*)/s);
    if (!tagM) break;
    tags.push({ name: tagM[1], props: new Multimap() });
    rest = tagM[2];
  }

  return { attrs, tags, label: rest.trimStart() };
}

