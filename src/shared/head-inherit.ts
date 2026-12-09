/**
 * head-inherit.ts
 *
 * Shared head-inheritance helpers for both the static builder (render-site.ts)
 * and the runtime origin loader (loader.ts).
 *
 * A file's head inherits from its `extends` targets if `head.meta` declares
 * `extends`, or otherwise falls back to its directory's `index.rvmark` chain.
 */

import type { Head, TagDef, OriginDef } from './parser.js';
import { Multimap } from './multimap.js';
import { RV_EXT, RVMARK_SEGMENT, resolveAddress, resolveMediaAddress, addressToFile } from './shared.js';

export const PATH_VALUED_META = new Set(['card-img']);

/** Directory `index.rvmark` chain above `file`, root-first, excluding `file` itself. */
export function dirIndexChain(file: string): string[] {
  const parts = file.split('/');
  const chain: string[] = ['index' + RV_EXT];
  for (let i = 0; i < parts.length - 1; i++) {
    chain.push(parts.slice(0, i + 1).join('/') + '/index' + RV_EXT);
  }
  return chain.filter(p => p !== file);
}

/** Resolve a single `extends` ref written in `declaringFile` to a content-relative path. */
export function resolveExtendsRef(ref: string, declaringFile: string): string {
  if (!ref || ref.startsWith('#') || ref.startsWith('@') || /^https?:\/\//i.test(ref)) {
    throw new Error(`rvmark: '${declaringFile}' extends invalid or cross-origin target '${ref}'`);
  }
  const resolved = resolveAddress(ref, RVMARK_SEGMENT + declaringFile);
  const target = resolved ? addressToFile(resolved) : null;
  if (!target) {
    throw new Error(`rvmark: '${declaringFile}' extends unresolvable target '${ref}'`);
  }
  return target;
}

/** Merge linearized ancestor heads (base-most first) into a single inherited Head. */
export function mergeInheritedHeads(
  ancestors: Array<{ address: string; head: Head }>,
  pathValuedMeta: ReadonlySet<string> = PATH_VALUED_META,
): Head {
  const meta = new Multimap();
  const tagDefs: Record<string, TagDef> = {};
  const origins: Record<string, OriginDef> = {};

  for (const { address, head } of ancestors) {
    for (const [k, v] of head.meta.allEntries()) {
      if (k === 'extends') continue;
      meta.append(k, pathValuedMeta.has(k) ? (resolveMediaAddress(v, address) ?? v) : v);
    }
    for (const [name, def] of Object.entries(head.tagDefs)) {
      tagDefs[name] = def.withSource(address);
    }
    Object.assign(origins, head.origins);
  }

  return { meta, tagDefs, origins };
}
