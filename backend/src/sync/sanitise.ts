/**
 * Message HTML → HTML that is safe to store and to show.
 *
 * Pure: markup in, markup out, no database or config, so the attacks it has to
 * withstand run as a table in sanitise.test.ts.
 *
 * **Everything happens inside the sanitiser's own pass.** Remote images used to
 * be deferred afterwards, by regular expressions over the sanitised string, and
 * that was a hole rather than a tidy-up: a pattern that deletes from inside one
 * attribute to somewhere in the following text deletes the closing quote
 * between them, and text that was inert becomes an `onmouseover`. Output of the
 * sanitiser is never edited as a string again.
 */

import sanitizeHtml from 'sanitize-html';

/** Functions a style value may call. An allow-list, because the functions that
 *  fetch (`url`, `src`, `image-set`, `cross-fade`, …) keep growing. */
const CSS_FUNCTIONS =
  'rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|calc|min|max|clamp|' +
  '(?:repeating-)?(?:linear|radial|conic)-gradient';

/**
 * A style value that cannot load anything.
 *
 * No backslash at all: `u\72l(` is `url(` once a browser has read the escape,
 * so a value with escapes cannot be judged by looking at it.
 */
const STYLE_VALUE = new RegExp(
  `^(?![\\s\\S]*(?:\\\\|(?<![\\w-])(?!(?:${CSS_FUNCTIONS})\\()[\\w-]+\\())`,
  'i',
);

const STYLE_PROPERTIES = [
  'color', 'background-color', 'background', 'text-align', 'text-decoration',
  'font-size', 'font-family', 'font-weight', 'font-style', 'line-height',
  'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right',
  'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
  'border', 'border-top', 'border-bottom', 'border-left', 'border-right',
  'border-radius', 'border-color', 'border-collapse',
  'width', 'max-width', 'height', 'min-height', 'vertical-align', 'white-space',
  'letter-spacing', 'list-style', 'list-style-type',
];

/**
 * The allow-list.
 *
 * Absent on purpose: `script`, `style`, `object`, `embed`, `form`, `input`,
 * `iframe`, `link`, `meta`, `base`. `style` is excluded as a *tag* — a
 * stylesheet inside the body can position an element over the app's own chrome —
 * while the `style` *attribute* is kept, because without it a great deal of real
 * mail renders as unformatted soup.
 */
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'a', 'abbr', 'address', 'area', 'article', 'aside', 'b', 'bdi', 'bdo', 'big',
    'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup',
    'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption',
    'figure', 'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
    'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'map', 'mark', 'nav', 'ol',
    'p', 'pre', 'q', 's', 'samp', 'section', 'small', 'span', 'strike', 'strong',
    'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
    'time', 'tr', 'tt', 'u', 'ul', 'var', 'wbr',
  ],
  allowedAttributes: {
    a: ['href', 'name', 'title', 'target', 'rel'],
    // `data-src` is only ever ours: the img transform below drops the sender's.
    img: ['src', 'data-src', 'alt', 'title', 'width', 'height', 'loading'],
    '*': ['style', 'class', 'align', 'valign', 'bgcolor', 'color', 'colspan',
          'rowspan', 'width', 'height', 'dir', 'lang', 'border', 'cellpadding',
          'cellspacing'],
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid'],
  allowedSchemesByTag: { img: ['data', 'cid'] },
  allowProtocolRelative: false,
  // `position: fixed` inside a mail body can float over the app's chrome even
  // from within a shadow root, because the shadow root is not a containing block.
  allowedStyles: {
    '*': {
      ...Object.fromEntries(STYLE_PROPERTIES.map((p) => [p, [STYLE_VALUE]])),
      display: [/^(block|inline|inline-block|table|table-row|table-cell|none|flex)$/i],
    },
  },
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript'],
};

/**
 * Sanitise a body, holding back every remote image.
 *
 * A remote image is a read receipt the sender did not ask permission for: it
 * reports the moment a message was opened, from which IP. Its address moves to
 * `data-src`, and the client restores it on request, per the user's
 * `remoteImages` preference. `srcset` is the same leak with more URLs in it and
 * is dropped.
 */
export function sanitiseHtml(html: string): { html: string; blocked: boolean } {
  let blocked = false;
  const out = sanitizeHtml(html, {
    ...OPTIONS,
    transformTags: {
      // Every link leaves the app, in a new tab, without handing the destination
      // a referrer or a window handle back to us.
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' },
      }),
      img: (tagName, attribs) => {
        const { src, srcset, 'data-src': _theirs, ...rest } = attribs;
        const url = (src ?? '').trim();
        const kept: Record<string, string> = rest;
        // Exactly three kinds of source survive. Anything else — relative, a
        // scheme with a tab in it, `data:text/html` — is not an image we show.
        if (/^https?:\/\//i.test(url)) {
          kept['data-src'] = url;
          blocked = true;
        } else if (/^(?:data:image\/|cid:)/i.test(url)) {
          kept.src = url;
        }
        if (srcset) blocked = true;
        return { tagName, attribs: kept };
      },
    },
  });
  return { html: out, blocked };
}
