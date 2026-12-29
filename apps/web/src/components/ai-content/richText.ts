import type { Options } from 'rehype-sanitize'

// Parse formatting only, then discard attributes before rendering any interactive content.
export const richText: Options = {
  tagNames: [
    'p', 'div', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote',
    'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sup', 'sub', 'kbd', 'code', 'pre',
    'ol', 'ul', 'li', 'input', 'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  attributes: {
    a: ['href'], img: ['src', 'alt'], code: [['className', /^language-[\w+#-]+$/, 'math-inline', 'math-display']],
    input: ['checked'], ol: ['start'],
  },
  strip: ['script', 'style', 'iframe', 'object', 'svg', 'math', 'template'],
}
