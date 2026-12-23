import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

function normalizeMathDelimitersOutsideCode(md: string): string {
  // Split by fenced code blocks and inline code spans so code is never touched
  const segments = md.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg
        .replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) => `\n$$\n${inner.trim()}\n$$\n`)
        .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);
    })
    .join('');
}

export function MarkdownMath({ content }: { content: string }) {
  const normalized = normalizeMathDelimitersOutsideCode(content);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkMath]}
      rehypePlugins={[[rehypeKatex, { strict: 'ignore', throwOnError: false }]]}
    >
      {normalized}
    </ReactMarkdown>
  );
}
