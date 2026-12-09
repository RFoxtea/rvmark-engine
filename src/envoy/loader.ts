/**
 * loader.ts
 *
 * File fetching with a per-session cache.
 *
 * Operates in canonical-address space (full URLs). The canonical address of a
 * .rvmark file is the URL its raw source is fetched from — same-origin local
 * files use location.origin; remote files use their declared origin.
 *
 * A file's source normally comes over HTTP. It can instead be handed to this
 * origin for the tab's lifetime — see SESSION_SOURCE_PREFIX below.
 *
 * Exports:
 *   invalidateLoaderCaches(baseUrl)  — drop everything cached for one origin
 *   loadRvmarkFile(address)         — resolve a canonical address → RvFile | null
 */

import { parse, resolveFile } from '../shared/parser.js';
import type { SourceFile, Head } from '../shared/parser.js';
import { Multimap } from '../shared/multimap.js';
import { RvFile } from './rv-file.js';
import { addressToFile, addressOrigin, RVMARK_SEGMENT, RV_EXT, stripRvExt } from '../shared/shared.js';
import { c3Linearize } from '../shared/c3.js';
import { dirIndexChain, resolveExtendsRef, mergeInheritedHeads } from '../shared/head-inherit.js';

// ── Source acquisition ────────────────────────────────────────────────────────
// getRvmarkSource is the abstraction step 7 (adapters) extends: today there are
// two implementations — the session override below, and plain fetch + text. An
// adapter-backed implementation will post to a Web Worker and return the
// synthesized rvmark source.

interface RvmarkSourceResult {
  source: string;
}

// Session override: source handed to this origin by whoever opened it, rather
// than served over HTTP. A host page (the playground) writes the text under
// this prefix and loads the site; the envoy finds it here instead of fetching.
//
// It is read here, on the origin's own side, and not carried in on the wire.
// The client asks for a node and gets one; nothing in the protocol says where
// the bytes came from, which is the point — an origin's storage layout is its
// own affair, and "the buffer in this tab" is a storage layout.
//
// sessionStorage rather than a message because the frame is the engine's to
// create, not the host page's to hold: there is no handle to post to before the
// first query, and threading one out through the client would put a host
// concern in the protocol. Per-tab by construction, which is what a scratch
// buffer wants.
const SESSION_SOURCE_PREFIX = 'rvmark:source:';

function sessionSource(file: string): string | null {
  try {
    return sessionStorage.getItem(SESSION_SOURCE_PREFIX + file);
  } catch (_) {
    // Storage can throw outright (disabled, partitioned, quota). An origin with
    // no session override is the ordinary case, not an error.
    return null;
  }
}

async function getRvmarkSource(address: string): Promise<RvmarkSourceResult> {
  // Same-origin only: an override names a file, and a file only means something
  // relative to an origin. A foreign address is served by ITS envoy, reading ITS
  // own session — not by this one reaching across.
  if (addressOrigin(address) === location.origin) {
    const file = addressToFile(address);
    const overridden = file === null ? null : sessionSource(file);
    // Empty source is a legitimate document, so test for null, not falsiness.
    if (overridden !== null) return { source: overridden };
  }

  // address is the canonical full URL of the .rvmark file to fetch.
  const url = addressToFetchUrl(address);
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const source = await res.text();
  // Content-type guard. A missing .rvmark can come back as HTTP 200 when the
  // server rewrites unknown paths to an HTML fallback (SPA catch-all, custom
  // 200 error page). Without this check the HTML would be parse()d as rvmark,
  // yielding a corrupt RvFile instead of a clean miss — which silently
  // defeats the caller's /index.rvmark fallback (see loadRvmarkFile). Treat an
  // HTML response as not-found so the fallback fires. We check both the
  // declared content-type and the body's leading bytes, because a server may
  // serve .rvmark as application/octet-stream (nginx default) yet still hand
  // back an HTML document for the miss.
  if (looksLikeHtml(res, source)) {
    throw new Error(`expected rvmark source, got HTML (${url})`);
  }
  return { source };
}

// True when the response body is an HTML document rather than rvmark source.
function looksLikeHtml(res: Response, source: string): boolean {
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('text/html')) return true;
  const head = source.trimStart().slice(0, 15).toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

// Compute the URL to fetch given a canonical address. The canonical address
// already encodes the fetch location: '<origin>/_rvmark/<file>'. We strip the
// fragment, and for same-origin addresses we use a relative URL so the dev
// server / production deployment URL doesn't need to be known.
function addressToFetchUrl(address: string): string {
  const hashIdx = address.indexOf('#');
  const noFrag = hashIdx === -1 ? address : address.slice(0, hashIdx);
  const origin = addressOrigin(noFrag);
  if (origin === '' || origin === location.origin) {
    return noFrag.slice(origin.length); // path-only
  }
  return noFrag;
}

// ── Raw file cache (first pass) ───────────────────────────────────────────────
// Keyed by canonical address (no fragment).

const rawCache = new Map<string, Promise<SourceFile>>();

function fetchRawFile(address: string): Promise<SourceFile> {
  const key = stripFragment(address);
  if (rawCache.has(key)) return rawCache.get(key)!;
  const p = getRvmarkSource(key)
    .then(({ source }) => parse(source))
    .catch(err => { rawCache.delete(key); throw err; });
  rawCache.set(key, p);
  return p;
}

function stripFragment(address: string): string {
  const i = address.indexOf('#');
  return i === -1 ? address : address.slice(0, i);
}

// ── Inherited head resolution ─────────────────────────────────────────────────
// Walks the index.rvmark chain within the file's own origin.

const inheritedHeadCache = new Map<string, Promise<Head>>();

// The head depends only on the index.rvmark chain above a file, not on the file
// itself — so every file in a directory resolves the identical head. Keying by
// address made each one walk and retain its own copy. The chain is fixed by the
// file's directory, plus whether the file IS that directory's index (which is
// skipped in its own chain), so those two are the key.
function inheritedHeadKey(address: string): string {
  const file = addressToFile(address);
  if (!file) return addressOrigin(address) + '|';
  const slash = file.lastIndexOf('/');
  const dir = slash === -1 ? '' : file.slice(0, slash + 1);
  const isOwnIndex = file === dir + 'index' + RV_EXT;
  return addressOrigin(address) + '|' + dir + (isOwnIndex ? '|self' : '');
}

function resolveInheritedHead(address: string, raw?: SourceFile): Promise<Head> {
  const key = stripFragment(address);
  const file = addressToFile(key);
  const origin = addressOrigin(key);
  const hasExtends = raw?.head.meta.has('extends') ?? false;
  const cacheKey = hasExtends && file ? `${origin}|file|${file}` : inheritedHeadKey(key);
  if (inheritedHeadCache.has(cacheKey)) return inheritedHeadCache.get(cacheKey)!;

  const p = (async (): Promise<Head> => {
    if (!file) return { meta: new Multimap(), tagDefs: {}, origins: {} };

    const loaded = new Map<string, SourceFile>();
    const parentsOf = new Map<string, string[]>();
    const seen = new Set<string>();
    if (raw) loaded.set(file, raw);

    async function ensureLoaded(f: string, requiredBy?: string): Promise<SourceFile | null> {
      if (loaded.has(f)) return loaded.get(f)!;
      try {
        const sf = await fetchRawFile(origin + RVMARK_SEGMENT + f);
        loaded.set(f, sf);
        return sf;
      } catch (_) {
        if (requiredBy) {
          throw new Error(`rvmark: '${requiredBy}' extends missing file '${f}'`);
        }
        return null;
      }
    }

    async function collect(f: string, requiredBy?: string): Promise<void> {
      if (seen.has(f)) return;
      seen.add(f);
      const sf = await ensureLoaded(f, requiredBy);
      if (!sf) { parentsOf.set(f, []); return; }

      if (sf.head.meta.has('extends')) {
        const targets = sf.head.meta.getAll('extends')
          .filter(v => v !== '')
          .map(ref => resolveExtendsRef(ref, f));
        parentsOf.set(f, targets);
        await Promise.all(targets.map(t => collect(t, f)));
      } else {
        const chain = dirIndexChain(f);
        const results = await Promise.all(chain.map(async idx => ({ idx, sf: await ensureLoaded(idx) })));
        const existing = results.filter(r => r.sf !== null).map(r => r.idx);
        parentsOf.set(f, existing);
        await Promise.all(existing.map(t => collect(t)));
      }
    }

    await collect(file);
    const ancestors = c3Linearize(file, f => parentsOf.get(f) ?? [], 'page inheritance')
      .slice(0, -1)
      .map(anc => ({ address: origin + RVMARK_SEGMENT + anc, head: loaded.get(anc)!.head }));
    return mergeInheritedHeads(ancestors);
  })();

  inheritedHeadCache.set(cacheKey, p);
  p.catch(() => inheritedHeadCache.delete(cacheKey));
  return p;
}

// ── RvFile cache ─────────────────────────────────────────────────────────
// Keyed by canonical address (no fragment).

const rvFileCache = new Map<string, Promise<RvFile>>();

function loadResolvedFile(address: string): Promise<RvFile> {
  const key = stripFragment(address);
  if (rvFileCache.has(key)) return rvFileCache.get(key)!;

  const p = (async (): Promise<RvFile> => {
    const raw = await fetchRawFile(key);
    const inheritedHead = await resolveInheritedHead(key, raw);
    const resolved = resolveFile(raw, inheritedHead);
    const file = addressToFile(key) ?? '';
    return new RvFile(resolved.nodeMap, resolved.roots, resolved.head, file, key);
  })();

  rvFileCache.set(key, p);
  p.catch(() => rvFileCache.delete(key));
  return p;
}

// ── Invalidation ──────────────────────────────────────────────────────────────
// Drop everything cached for one baseUrl. The store belongs to the origin now,
// so this is reached only through `Origin.invalidate` (origin.ts) — the loader
// is not something a caller outside gets to poke.
export function invalidateLoaderCaches(baseUrl: string): void {
  for (const cache of [rawCache, rvFileCache] as Map<string, unknown>[]) {
    for (const key of [...cache.keys()]) if (key.startsWith(baseUrl)) cache.delete(key);
  }
  for (const key of [...inheritedHeadCache.keys()]) {
    if (key.startsWith(baseUrl + '|')) inheritedHeadCache.delete(key);
  }
}

// ── loadRvmarkFile ────────────────────────────────────────────────────────────
// Resolve a canonical address → RvFile. Tries <file>/index.rvmark fallback.
export async function loadRvmarkFile(address: string): Promise<RvFile | null> {
  const key = stripFragment(address);
  const file = addressToFile(key);
  if (!file) return null;

  try {
    return await loadResolvedFile(key);
  } catch (_) {
    const origin = addressOrigin(key);
    const fallbackFile = stripRvExt(file) + '/index' + RV_EXT;
    const fallbackAddress = origin + RVMARK_SEGMENT + fallbackFile;
    try {
      return await loadResolvedFile(fallbackAddress);
    } catch (_2) { return null; }
  }
}
