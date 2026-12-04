/**
 * listbox-utils.ts
 *
 * Shared listbox wiring for type handlers (text, block, tr).
 * Implements the full canonical behaviour:
 *   - state var pre-declaration
 *   - _rvmarkSpan annotation on DOM elements from spanMap
 *   - applyOptionSelection: clear prev assignments, apply new, expandNode
 *   - resetSelection: clear assignments, restore children
 *   - scroll selected option into view
 *   - onActivate for link-type options
 *   - default {selected} initial selection
 */

import { createListboxNav } from './listbox.js';
import { Multimap } from '../shared/multimap.js';
import type { ListboxNav } from './listbox.js';
import type { ParsedSpanAttrs } from './markdown.js';
import { BARE_MUTATION_KEY } from './markdown.js';
import { RenderNode } from './render-node.js';
import type { RvNode } from './render-node.js';
import type { ToggleSet } from './toggle-set.js';
import { expandNode, applyEventAttr } from './handler-utils.js';
import { sidepanelNotifySelection } from './sidepanel.js';
import { childrenOf } from './origin-host.js';

// Shared empty attr set for elements with no parsed span (e.g. an author-written
// [role=option] that never went through the span extension).
const EMPTY_SPAN: ParsedSpanAttrs = new Multimap();

export interface ListboxConfig {
  /** The element that receives role=listbox and contains [role=option] elements. */
  optionContainer: HTMLElement;
  /** The root element passed to createListboxNav (content div). */
  navRoot: HTMLElement;
  /** spanMap from mdInlineWithSpans / mdToHtmlWithSpans. */
  spanMap: Map<number, ParsedSpanAttrs>;
  /** The RenderNode owning this listbox. */
  rn: RenderNode;
  /** Source node, used to restore children on reset. */
  rvNode: RvNode;
  /** If true, scroll the selected option to the centre of optionContainer on select. */
  scrollOnSelect?: boolean;
  /** If true, reset the listbox to its resting state when the owning node is
   *  deselected. That state is no-option normally, and the default option when
   *  `nonempty` — the two attributes are independent. */
  volatile?: boolean;
  /** If true, the no-option state does not exist: one option is selected from
   *  the start and nothing can deselect it. For a listbox that is a setting
   *  rather than a browsing state — a language switch, say — where "none" is
   *  not a meaningful reading position. */
  nonempty?: boolean;
  /** The node's toggle set, so a transcluding option can take the hill (§1c).
   *  Optional: a listbox on a node with no toggle set still works, it simply
   *  has no one to contend with. */
  toggles?: ToggleSet;
}

export function wireListbox(cfg: ListboxConfig): ListboxNav {
  const { optionContainer, navRoot, spanMap, rn, rvNode, scrollOnSelect, volatile, nonempty, toggles } = cfg;

  // Annotate DOM elements with their parsed span attrs
  for (const el of optionContainer.querySelectorAll<HTMLElement>('[data-rvmark-span]')) {
    const ordinal = parseInt(el.getAttribute('data-rvmark-span')!, 10);
    const parsed  = spanMap.get(ordinal);
    if (parsed) (el as any)._rvmarkSpan = parsed;
  }


  let _prevEl: HTMLElement | null = null;

  const spanOf = (el: HTMLElement): ParsedSpanAttrs => (el as any)._rvmarkSpan ?? EMPTY_SPAN;

  // Every value of an event key fires, in source order — a span may declare the
  // same on-* handler more than once.
  const fireSpanEvent = (el: HTMLElement, key: string) => {
    for (const v of spanOf(el).getAll(key)) applyEventAttr(v, rn);
  };

  const applyOptionSelection = (el: HTMLElement) => {
    const params = spanOf(el);
    // No on-action here: an option is selection-driven, so its own mutations
    // ride on-select and are fired by the caller. `on-action` on an option means
    // what it means everywhere — the context-sensitive gesture — and belongs to
    // onActivate alone.
    const transclude = params.get('transclude');
    // Only a TRANSCLUDING option takes the hill (§1c). A targetless option —
    // Euclid's `[BCD]{let &e-ri = …}`, thousands of them — makes no claim on
    // the children area, so it must not touch it: it takes nothing and knocks
    // nobody off, which is what lets a manual toggle stay open while the reader
    // arrows across the highlights beneath it.
    if (!transclude) return;
    toggles?.takeHillForOption(el);
    // No reveal scroll here, unlike a manual toggle. This runs on every change
    // of selection, arrow keys included — a reader sweeping across Euclid's
    // highlights would be chased by a scroll per keypress. A manual toggle is a
    // committed gesture and gets framed; a selection sweep is not.
    void expandNode(rn, transclude);
  };

  const nav = createListboxNav(
    navRoot,
    optionContainer,
    () => [...optionContainer.querySelectorAll<HTMLElement>('[role="option"]')],
    {
      onSelect(_idx, el, source) {
        if (_prevEl && _prevEl !== el) {
          fireSpanEvent(_prevEl, 'on-deselect');
          fireSpanEvent(_prevEl, 'on-blur');
          // Deselection turns an option off, so it stops holding the hill. If
          // the newly selected option transcludes it takes the hill below and
          // fills the area; if it does not, the area is emptied here — an
          // option's content must not outlive its selection.
          if (toggles?.isSpanOpen(_prevEl)) {
            toggles.releaseIfHolder(_prevEl);
            if (!spanOf(el).get('transclude')) rn.setChildren([]);
          }
        }
        applyOptionSelection(el);
        rn.spanSlide = spanOf(el).get('slide') ?? null;
        if (RenderNode.currentSelection === rn && navRoot.getAttribute('aria-selected') === 'true') {
          sidepanelNotifySelection(rn);
        }
        fireSpanEvent(el, 'on-select');
        fireSpanEvent(el, 'on-focus');
        _prevEl = el;
        // A click needs no scroll: the reader already has the option under the
        // pointer, and yanking it to the centre moves the thing they just hit.
        // Keyboard selection is the case that needs it — arrowing off the
        // visible run would otherwise walk the selection out of sight.
        if (scrollOnSelect && source !== 'click') {
          const elRect        = el.getBoundingClientRect();
          const containerRect = optionContainer.getBoundingClientRect();
          optionContainer.scrollTop +=
            (elRect.top - containerRect.top) - (optionContainer.clientHeight / 2 - el.clientHeight / 2);
        }
      },
      // Action is the context-sensitive gesture (Enter/Space, committing click),
      // never selection — an option's own state mutations ride `on-select` and
      // have already fired by the time we get here. So this runs only what the
      // author explicitly filed under `on-action`, and consumes the key only if
      // there was something to run.
      //
      // An option that consumes nothing leaves Enter to the node, which is what
      // lets a block node still focus its scroll area while one of its
      // options is selected.
      onActivate(_idx, el) {
        const actions = spanOf(el).getAll('on-action');
        for (const v of actions) applyEventAttr(v, rn);
        if (el.tagName === 'A') { (el as HTMLAnchorElement).click(); return true; }
        return actions.length > 0;
      },
      onReset() {
        let heldHill = false;
        if (_prevEl) {
          fireSpanEvent(_prevEl, 'on-deselect');
          fireSpanEvent(_prevEl, 'on-blur');
          heldHill = !!toggles?.isSpanOpen(_prevEl);
          if (heldHill) toggles!.releaseIfHolder(_prevEl);
          _prevEl = null;
        }
        // Restore the node's own children only when the listbox itself held the
        // hill (or there is no toggle set to hold it). A manual toggle holding
        // the hill is untouched by deselection — nothing knocked it off, so it
        // stands. `on-nothing` still fires either way: it is a fact
        // about selection, not about the children area, and Euclid relies on it
        // to clear the diagram highlight.
        if (heldHill || !toggles || toggles.hillIsFree()) {
          void childrenOf(rvNode).then(kids => rn.setChildren(kids, null));
        }
        rn.spanSlide = null;
        if (RenderNode.currentSelection === rn && navRoot.getAttribute('aria-selected') === 'true') {
          sidepanelNotifySelection(rn);
        }
        for (const v of rn.attrs.getAll('on-nothing')) applyEventAttr(v, rn);
      },
      nonempty,
    },
  );

  optionContainer.querySelectorAll<HTMLElement>('[role="option"]').forEach(el => nav.wireOption(el));

  // Apply default {selected} if any option declares it. A nonempty listbox has
  // no no-option state to rest in, so it falls back to the first option — the
  // author gets the guarantee without having to mark one, and {selected} stays
  // the way to choose which.
  const options    = [...optionContainer.querySelectorAll<HTMLElement>('[role="option"]')];
  const explicitIdx = options.findIndex(el => (el as any)._rvmarkSpan?.has('selected'));
  const defaultIdx  = explicitIdx !== -1 ? explicitIdx : (nonempty && options.length ? 0 : -1);
  if (defaultIdx !== -1) nav.select(defaultIdx);

  if (volatile) {
    // Volatile returns the listbox to its resting state on deselect. For a
    // nonempty listbox that state is the default option, not none — the two
    // attributes are independent, and reset() would refuse anyway.
    navRoot.addEventListener('rvmark-deselect', () => {
      if (nonempty) { if (nav.activeIdx() !== defaultIdx) nav.select(defaultIdx); return; }
      if (nav.activeIdx() !== -1) nav.reset();
    });
  }

  return nav;
}

// ── Option toggles vs manual toggles ───────────────────────────────────────
//
// Everything expandable is a toggle; `{option}` names what DRIVES one:
//   option toggle — on when selected,  off when deselected   (arrow keys)
//   manual toggle — on when activated, off when re-activated (Tab, Enter/Space)
//
// `{option; toggle}` is redundant rather than a compose case: an option already
// is a toggle. There is no `activate` attribute — the fork it expressed is
// carried by `{option}`, so no span leaves the question open.
// See rvmark-site/notes/implemented/toggle-spans-design-note.md §1c.

export function spanIsSelectionDriven(span: ParsedSpanAttrs, nodeAttrs: Multimap): boolean {
  // A targetless {toggle} is a checkbox (§6), never an option: it is
  // independently on/off, where an option is one-of-N. Tested before {option}
  // so that even `{option; toggle}` with no target stays a checkbox rather
  // than joining a listbox it cannot behave like.
  if (span.has('toggle') && !span.get('transclude')) return false;
  // `{option}` is explicit and settles it.
  if (span.has('option')) return true;
  // An explicit span-level `{toggle}` opts OUT of an inherited node-level
  // listbox. Without this a node carrying {listbox-volatile} — which Euclid
  // applies to every node through the [.euclid] tag — would demote its
  // citations to options, and §1c's "Why Euclid works" needs exactly the mix it
  // forbade: targetless highlight options arrowed across while a manual-toggle
  // citation holds the hill. Span-level beats node-level because the node
  // attribute is a default for spans that do not say, not an override.
  if (span.has('toggle')) return false;
  // A node declared {listbox} says its spans are options — declaring the group
  // and then having its members not be options would make the attribute mean
  // nothing.
  //
  // {listbox-nonempty} is deliberately NOT in this list. It constrains the
  // listbox that exists (no no-option state); it does not claim the node's spans
  // the way {listbox} does. A block carrying a citation toggle beside a language
  // switch — docs/philosophy — declares it for the switch, and the citation must
  // stay a manual toggle.
  if (nodeAttrs.has('listbox') || nodeAttrs.has('listbox-volatile')) return true;
  // A targetless mutating span is an option by inference: it goes nowhere, so
  // the only thing it can be driven by is selection. isListbox() already builds
  // a listbox out of such spans (`[A]{set &step = a}` with no marker anywhere),
  // and the two must agree — a span that is a listbox member there but not
  // selection-driven here would have its mutation left under on-action and
  // never fire, since selection is the only event it ever sees.
  return !span.get('transclude') &&
    (span.has(BARE_MUTATION_KEY) || span.has('on-select') || span.has('on-deselect') || span.has('slide'));
}

export function isListbox(
  attrs: Multimap,
  spanMap: Map<number, ParsedSpanAttrs>,
): boolean {
  // `on-select` is tested alongside `on-action` because an option's bare
  // mutations are re-filed from one to the other once its kind is known (see
  // retargetBareMutations). This runs before that pass today, but testing both
  // keeps the answer stable regardless of call order.
  // {listbox-nonempty} is not tested here either: it says how the listbox
  // behaves, not that there is one. A node with only toggles and that attribute
  // has no listbox, and building an empty one would give it a role=listbox with
  // nothing to select.
  // A checkbox is excluded: its bare mutation files under on-action like any
  // other, so without this a label of pure checkboxes would build a listbox
  // around controls that are not options and carry no role="option".
  const isCheckbox = (s: ParsedSpanAttrs) => s.has('toggle') && !s.get('transclude');
  return attrs.has('listbox') ||
    [...spanMap.values()].some(s => !isCheckbox(s) &&
      (s.has('option') || s.has('on-action') || s.has('on-select') || spanIsSelectionDriven(s, attrs)));
}
