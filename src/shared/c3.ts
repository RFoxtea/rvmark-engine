/**
 * c3.ts
 *
 * C3 superclass linearization for rvmark's later-wins inheritance lists.
 *
 * Used by both tag inheritance (`extends` in tag defs) and page inheritance
 * (`extends` in file heads). In rvmark, later `extends` entries have higher
 * precedence; C3 expects highest-precedence parents first, so we reverse each
 * node's parent list going in and reverse the resulting MRO coming out
 * (base-most ancestor first, target last).
 */

export function c3Merge(seqs: string[][], label: string): string[] {
  const out: string[] = [];
  const remaining = seqs.map(s => [...s]).filter(s => s.length > 0);
  while (remaining.length > 0) {
    let candidate: string | null = null;
    for (const seq of remaining) {
      const head = seq[0];
      if (remaining.every(other => !other.slice(1).includes(head))) {
        candidate = head;
        break;
      }
    }
    if (candidate === null) {
      throw new Error(`rvmark: inconsistent inheritance hierarchy for '${label}'`);
    }
    out.push(candidate);
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (remaining[i][0] === candidate) remaining[i].shift();
      if (remaining[i].length === 0) remaining.splice(i, 1);
    }
  }
  return out;
}

/**
 * Compute C3 linearization in emission order (base-most ancestor first, `root` last).
 * `getParents(id)` returns parents in authored order (lowest-to-highest precedence).
 */
export function c3Linearize(
  root: string,
  getParents: (id: string) => string[],
  kind = 'inheritance',
): string[] {
  const mroCache = new Map<string, string[]>();
  const visiting = new Set<string>();

  function mro(id: string): string[] {
    if (mroCache.has(id)) return mroCache.get(id)!;
    if (visiting.has(id)) {
      throw new Error(`rvmark: cyclic ${kind} involving '${id}'`);
    }
    visiting.add(id);
    const parents = [...getParents(id)].reverse();
    const res = parents.length === 0
      ? [id]
      : [id, ...c3Merge([...parents.map(p => mro(p)), parents], root)];
    visiting.delete(id);
    mroCache.set(id, res);
    return res;
  }

  return mro(root).reverse();
}
