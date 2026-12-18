/**
 * types/image.ts
 *
 * Renders an image in the node body.
 * Syntax: {= image} https://example.com/photo.jpg
 *      or {type: image; src: https://example.com/photo.jpg}
 * Optional: alt: some description
 * Optional: dark-mode: invert | background | none
 * Optional: align: left | center (default) | right
 * Optional: width: CSS length (e.g. 50%, 300px) — responsive target width
 *   (clamped to the column width; clears the theme's `--img-max-h` cap)
 * Optional: height: CSS length — responsive target height (scales up or down
 *   to reach the height, shrinking proportionally on narrow viewports; clears
 *   the theme's `--img-max-h` cap)
 * Optional: ratio: w/h (e.g. 4/3, 16:9) — reserves the box before load, so the
 *   page does not shift when the image arrives. Ignored when height is set, as
 *   in CSS, where a used height overrides aspect-ratio.
 */

import './image.declare.js';
import type { NodeTypeFactory, RenderNode } from '../client/render-node.js';
import { factoryRegister } from '../client/render-node.js';
import { copyPermalink, treeNavKeydown, actionKeydown, resolveBox } from '../client/handler-utils.js';
import { ToggleSet } from '../client/toggle-set.js';
import { BaseTypeHandler } from '../client/base-handler.js';
import { resolveMediaOn } from '../client/origin-host.js';

const DARK_MODE_CLASSES: Record<string, string> = {
  invert:     'img-body--dark-invert',
  background: 'img-body--dark-background',
};

const ALIGN_CLASSES: Record<string, string> = {
  left:   'img-body--left',
  center: 'img-body--center',
  right:  'img-body--right',
};

// Inline image data needs no resolving, and an <img> runs no script in it.
const DATA_IMAGE_RE = /^data:image\//i;

class ImageTypeHandler extends BaseTypeHandler {
  // Filled once the origin answers. The keydown handler below closes over the
  // handler rather than a local, so a copy issued before the URL lands is a
  // no-op rather than a copy of the wrong thing.
  private url: string | null = null;

  constructor(renderNode: RenderNode) {
    super(renderNode, 'a[href]');
    const rvNode = renderNode.rvNode;
    const attrs = rvNode.attrs;
    const rawUrl = (attrs.get('src') ?? rvNode.label ?? '').trim() || null;
    const alt        = attrs.get('alt') ?? '';
    const darkClass  = DARK_MODE_CLASSES[attrs.get('dark-mode') ?? ''] ?? '';
    const alignClass = ALIGN_CLASSES[attrs.get('align') ?? ''] ?? ALIGN_CLASSES.center;
    const box        = resolveBox(attrs, 'image');

    const content = this.content;
    const li = renderNode.li;

    renderNode.holdReady((async () => {
      const inline   = !!rawUrl && DATA_IMAGE_RE.test(rawUrl);
      const resolved = inline ? rawUrl : await resolveMediaOn(rvNode, rawUrl);
      if (!resolved) return;
      const proto = (resolved.match(/^([a-zA-Z][a-zA-Z0-9+\-.]*):/) ?? [])[1]?.toLowerCase();
      if (!inline && proto && !['http', 'https'].includes(proto)) return;
      this.url = resolved;

      const figure = document.createElement('figure');
      figure.className = ['img-body', darkClass, alignClass].filter(Boolean).join(' ');

      const img = document.createElement('img');
      img.referrerPolicy = 'no-referrer';
      img.alt     = alt;
      img.loading = 'lazy';
      if (box.width && box.height) {
        img.style.width     = box.width;
        img.style.height    = box.height;
        img.style.maxHeight = 'none';
      } else if (box.width) {
        img.style.width     = box.width;
        img.style.maxHeight = 'none';
      } else if (box.height) {
        // Hold height before load so unloaded images don't collapse to 0px;
        // once natural dimensions are known, express target height via width
        // (with height: auto; max-width: 100%) so small images upscale and
        // narrow columns shrink proportionally without distortion.
        img.style.height    = box.height;
        img.style.maxHeight = box.height;
        const targetH = box.height;
        const applyTargetHeight = () => {
          if (!targetH.endsWith('%') && img.naturalWidth > 0 && img.naturalHeight > 0) {
            img.style.height = '';
            img.style.width = `calc(${targetH} * ${img.naturalWidth / img.naturalHeight})`;
          } else {
            img.style.height = targetH;
          }
          img.style.maxHeight = 'none';
        };
        img.addEventListener('load', applyTargetHeight, { once: true });
      }
      if (box.ratio) img.style.aspectRatio = box.ratio;
      img.src = resolved;
      figure.appendChild(img);

      content.appendChild(figure);
    })());

    content.addEventListener('keydown', (e) => {
      if (e.target !== content) return;
      if (actionKeydown(e, renderNode)) return;
      if (e.key === 'c') {
        if (e.ctrlKey || e.metaKey) {
          // Defer to the browser whenever there is a selection to copy.
          if (this.url && !window.getSelection()?.toString()) {
            copyImage(this.url, alt);
            e.preventDefault();
          }
        } else {
          copyPermalink(renderNode);
          e.preventDefault();
        }
        return;
      }
      treeNavKeydown(e, content, li);
    });

    new ToggleSet(renderNode, attrs, { alwaysOpen: true }).mountOnce();
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// image/png is the only bitmap type the Clipboard API requires implementations
// to support, so anything else is re-encoded through a canvas. That needs the
// image to be CORS-readable, and it rasterises — an animated GIF becomes one
// frame — so the html and plain flavours are always written alongside it as
// the lossless fallbacks a receiving app can prefer.
async function pngBlob(url: string): Promise<Blob> {
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (blob.type === 'image/png') return blob;

  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width  = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(b => b ? resolve(b) : reject(new Error('encode failed')), 'image/png');
  });
}

function copyImage(url: string, alt: string): void {
  const absolute = new URL(url, window.location.href).href;
  const html = `<img src="${esc(absolute)}" alt="${esc(alt)}">`;
  const item = {
    // Safari rejects a write whose ClipboardItem was built from an awaited
    // value — the gesture is considered spent — so the png is handed over as a
    // pending promise instead.
    'image/png':  pngBlob(absolute),
    'text/html':  new Blob([html],     { type: 'text/html' }),
    'text/plain': new Blob([absolute], { type: 'text/plain' }),
  };
  navigator.clipboard.write([new ClipboardItem(item)])
    // A tainted canvas, a CORS-less host or an unsupported source format all
    // land here; the URL is still worth having.
    .catch(() => navigator.clipboard.writeText(absolute).catch(() => {}));
}

const imageFactory: NodeTypeFactory = {
  create(renderNode) {
    return new ImageTypeHandler(renderNode);
  },
  staticRenderBody(node, ctx) {
    const rawUrl = (node.attrs.get('src') ?? node.label ?? '').trim() || null;
    const url = rawUrl && DATA_IMAGE_RE.test(rawUrl) ? rawUrl : rawUrl ? ctx.resolveMedia(node, rawUrl) : null;
    if (!url) return null;
    const alt        = node.attrs.get('alt') ?? '';
    const darkClass  = DARK_MODE_CLASSES[node.attrs.get('dark-mode') ?? ''] ?? '';
    const alignClass = ALIGN_CLASSES[node.attrs.get('align') ?? ''] ?? ALIGN_CLASSES.center;
    const cls        = ['img-body', darkClass, alignClass].filter(Boolean).join(' ');
    const box        = resolveBox(node.attrs, 'image');
    // Every part is allowlisted before it gets here, so the declarations are
    // built from validated tokens rather than raw attribute text.
    const decls      = [
      box.width                 ? `width:${box.width}`             : '',
      box.width && box.height   ? `height:${box.height}`           : '',
      box.width                 ? 'max-height:none'                : '',
      !box.width && box.height  ? `max-height:${box.height}`       : '',
      box.ratio                 ? `aspect-ratio:${box.ratio}`      : '',
    ].filter(Boolean).join(';');
    const styleAttr  = decls ? ` style="${esc(decls)}"` : '';
    return `<figure class="${esc(cls)}"><img src="${esc(url)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer"${styleAttr}></figure>`;
  },
};

factoryRegister('image', imageFactory);
