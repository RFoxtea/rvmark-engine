/**
 * bullet-svg.ts — shared SVG stencil preparation and default markers.
 *
 * Used by both the Node build (site.ts / render-site.ts) and the browser
 * runtime (handler-utils.ts) so static fallback and hydrated DOM share the
 * exact same inline <svg> markup.
 */

export const DEFAULT_BULLET_SVG =
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/></svg>';

export const DEFAULT_TOGGLE_SVG =
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.5 3.67L13 8L5.5 12.33Z"/></svg>';

export interface ThemeIcons {
  dot:        string;
  arrow:      string;
  badge:      string;
  spanMarker: string;
}

const FORBIDDEN_SVG_TAGS = /<(?:script|foreignObject|use|style|a|animate\w*|set|discard|mpath|image)\b[^>]*>[\s\S]*?<\/\s*(?:script|foreignObject|use|style|a|animate\w*|set|discard|mpath|image)\s*>|<(?:script|foreignObject|use|style|a|animate\w*|set|discard|mpath|image)\b[^>]*\/?>/gi;
const FORBIDDEN_ROOT_ATTRS = /\s+(?:on\w+|href|xlink:href|style|width|height|fill|class|aria-hidden)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const FORBIDDEN_INNER_ATTRS = /\s+(?:on\w+|href|xlink:href|style)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

export function prepareSvgStencil(raw: string, cls: string, extraHead = ''): string {
  let svg = raw.replace(/<\?xml[\s\S]*?\?>/gi, '').replace(/<!DOCTYPE[\s\S]*?>/gi, '').trim();
  svg = svg.replace(FORBIDDEN_SVG_TAGS, '');
  const openEnd = svg.indexOf('>');
  if (!/^<svg\b/i.test(svg) || openEnd === -1) return '';
  const head = svg.slice(0, openEnd).replace(FORBIDDEN_ROOT_ATTRS, '');
  const body = svg.slice(openEnd).replace(FORBIDDEN_INNER_ATTRS, '');
  return `${head} class="${cls}" fill="currentColor" aria-hidden="true"${extraHead}${body}`;
}

export function buildThemeIcons(bulletRaw?: string | null, toggleRaw?: string | null): ThemeIcons {
  const b = (bulletRaw && prepareSvgStencil(bulletRaw, 'toggle-dot')) || prepareSvgStencil(DEFAULT_BULLET_SVG, 'toggle-dot');
  const t = (toggleRaw && prepareSvgStencil(toggleRaw, 'toggle-arrow')) || prepareSvgStencil(DEFAULT_TOGGLE_SVG, 'toggle-arrow');
  const badge = (toggleRaw && prepareSvgStencil(toggleRaw, 'toggle-badge', ' stroke="var(--row-bg, var(--bg))" stroke-width="2.5" stroke-linejoin="round" paint-order="stroke"'))
    || prepareSvgStencil(DEFAULT_TOGGLE_SVG, 'toggle-badge', ' stroke="var(--row-bg, var(--bg))" stroke-width="2.5" stroke-linejoin="round" paint-order="stroke"');
  const spanMarker = (toggleRaw && prepareSvgStencil(toggleRaw, 'span-toggle-marker'))
    || prepareSvgStencil(DEFAULT_TOGGLE_SVG, 'span-toggle-marker');
  return { dot: b, arrow: t, badge, spanMarker };
}
