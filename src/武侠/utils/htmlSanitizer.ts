const ALLOWED_TAGS = new Set([
  'div', 'span', 'p', 'br', 'hr',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'details', 'summary',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'section', 'article', 'header', 'footer', 'aside', 'nav', 'figure', 'figcaption',
  'a', 'img', 'ruby', 'rt', 'rp', 'abbr', 'cite', 'q', 'time', 'kbd', 'samp', 'var',
  'style',
]);

const DROP_SUBTREE_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'applet', 'frame', 'frameset',
  'form', 'input', 'button', 'select', 'textarea',
  'link', 'meta', 'base', 'svg', 'math', 'template', 'noscript',
  'audio', 'video', 'source', 'canvas', 'portal',
]);

const GLOBAL_ATTRS = new Set(['class', 'style', 'title', 'dir', 'lang', 'open', 'role', 'aria-label', 'aria-hidden']);
const TABLE_ATTRS = new Set(['colspan', 'rowspan', 'scope']);
const IMG_ATTRS = new Set(['src', 'alt', 'width', 'height', 'loading']);
const LINK_ATTRS = new Set(['href', 'target', 'rel']);

const DANGEROUS_CSS_RE = /(?:expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|@import\b|@charset\b|@namespace\b)/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_HTTP_RE = /^https?:\/\//i;
const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|#)/i;
const CSS_URL_RE = /url\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi;

function isSafeCssUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return true;
  return SAFE_HTTP_RE.test(trimmed) || SAFE_DATA_IMAGE_RE.test(trimmed);
}

function sanitizeInlineStyle(styleValue: string): string {
  const kept: string[] = [];
  for (const decl of styleValue.split(';')) {
    const trimmed = decl.trim();
    if (!trimmed) continue;
    if (DANGEROUS_CSS_RE.test(trimmed)) continue;
    if (/^position\s*:\s*fixed\b/i.test(trimmed)) continue;
    let unsafeUrl = false;
    trimmed.replace(CSS_URL_RE, (_m, _q, url) => {
      if (!isSafeCssUrl(url)) unsafeUrl = true;
      return '';
    });
    if (!unsafeUrl) kept.push(trimmed);
  }
  return kept.join('; ');
}

function sanitizeCssBody(body: string): string {
  return body
    .replace(CSS_URL_RE, (match, _quote, url) => (isSafeCssUrl(url) ? match : 'none'))
    .replace(/position\s*:\s*fixed\b/gi, 'position: relative')
    .split(';')
    .filter(decl => !DANGEROUS_CSS_RE.test(decl))
    .join(';');
}

function scopeSelector(selector: string, scopeClass: string): string {
  const trimmed = selector.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(scopeClass)) return trimmed;
  if (/^(?:html|body|:root|\*)(?:[\s>+~.:[#]|$)/i.test(trimmed)) {
    return trimmed.replace(/^(?:html|body|:root|\*)/i, scopeClass);
  }
  return `${scopeClass} ${trimmed}`;
}

export function scopeStyleCss(rawCss: string, scopeClass = '.maintext-html'): string {
  const cleaned = rawCss
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@(?:import|charset|namespace)\b[^;{}]*(?:;|$)/gi, '');

  const processBlock = (input: string): string => {
    let out = '';
    let i = 0;
    while (i < input.length) {
      const openIdx = input.indexOf('{', i);
      if (openIdx === -1) break;
      const header = input.slice(i, openIdx).trim();
      let depth = 1;
      let j = openIdx + 1;
      while (j < input.length && depth > 0) {
        if (input[j] === '{') depth++;
        else if (input[j] === '}') depth--;
        j++;
      }
      const inner = input.slice(openIdx + 1, j - 1);
      i = j;
      if (!header || DANGEROUS_CSS_RE.test(header)) continue;

      if (/^@(?:media|supports|container|layer)\b/i.test(header)) {
        out += `${header} { ${processBlock(inner)} }\n`;
      } else if (/^@(?:-webkit-)?keyframes\b/i.test(header)) {
        out += `${header} { ${sanitizeCssBody(inner)} }\n`;
      } else if (header.startsWith('@')) {
        continue;
      } else {
        const scopedSelectors = header
          .split(',')
          .map(sel => scopeSelector(sel, scopeClass))
          .filter(Boolean)
          .join(', ');
        if (scopedSelectors) {
          out += `${scopedSelectors} { ${sanitizeCssBody(inner)} }\n`;
        }
      }
    }
    return out.trim();
  };

  return processBlock(cleaned);
}

function sanitizeElement(el: Element, doc: Document): Node | null {
  const tag = el.tagName.toLowerCase();
  if (DROP_SUBTREE_TAGS.has(tag)) return null;

  if (tag === 'style') {
    const scoped = scopeStyleCss(el.textContent || '');
    if (!scoped) return null;
    const styleEl = doc.createElement('style');
    styleEl.textContent = scoped;
    return styleEl;
  }

  if (!ALLOWED_TAGS.has(tag)) {
    const frag = doc.createDocumentFragment();
    for (const child of Array.from(el.childNodes)) {
      const clean = sanitizeNode(child, doc);
      if (clean) frag.appendChild(clean);
    }
    return frag;
  }

  const next = doc.createElement(tag);
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    const val = attr.value;
    if (name.startsWith('on') || name === 'data-wuxia-automation') continue;
    const allowed =
      GLOBAL_ATTRS.has(name) ||
      name.startsWith('data-') ||
      (TABLE_ATTRS.has(name) && (tag === 'td' || tag === 'th' || tag === 'col' || tag === 'colgroup')) ||
      (IMG_ATTRS.has(name) && tag === 'img') ||
      (LINK_ATTRS.has(name) && tag === 'a');
    if (!allowed) continue;

    if (name === 'style') {
      const cleanStyle = sanitizeInlineStyle(val);
      if (cleanStyle) next.setAttribute('style', cleanStyle);
      continue;
    }
    if (name === 'href') {
      if (SAFE_HREF_RE.test(val.trim())) next.setAttribute('href', val.trim());
      continue;
    }
    if (name === 'src') {
      const trimmed = val.trim();
      if (SAFE_HTTP_RE.test(trimmed) || SAFE_DATA_IMAGE_RE.test(trimmed)) next.setAttribute('src', trimmed);
      continue;
    }
    if (name === 'target') {
      if (val === '_blank' || val === '_self') next.setAttribute('target', val);
      continue;
    }
    next.setAttribute(name, val);
  }
  if (tag === 'a' && next.hasAttribute('href')) {
    next.setAttribute('rel', 'noopener noreferrer');
  }

  for (const child of Array.from(el.childNodes)) {
    const clean = sanitizeNode(child, doc);
    if (clean) next.appendChild(clean);
  }
  return next;
}

function sanitizeNode(node: Node, doc: Document): Node | null {
  if (node.nodeType === 3) return doc.createTextNode(node.textContent || '');
  if (node.nodeType === 1) return sanitizeElement(node as Element, doc);
  return null;
}

export function sanitizeDisplayHtml(html: string): string {
  if (!html) return '';
  if (typeof DOMParser === 'undefined') {
    return html.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  }
  const parser = new DOMParser();
  const parsed = parser.parseFromString(`<body>${html}</body>`, 'text/html');
  const outDoc = document.implementation.createHTMLDocument('');
  const container = outDoc.createElement('div');
  for (const child of Array.from(parsed.body.childNodes)) {
    const clean = sanitizeNode(child, outDoc);
    if (clean) container.appendChild(clean);
  }
  return container.innerHTML;
}
