import { Play } from 'lucide-react';
import { isMap, isSeq, parseDocument } from 'yaml';
import { useMemo, useState } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import type { Element, Root } from 'hast';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

import type { MarkdownImageContext } from '@/shared/types';
import { markdownUrlTransform } from '@/shared/utils';
import MarkdownCodeBlock from '@/modules/code-editor/markdown/MarkdownCodeBlock';
import MarkdownPreviewImage from '@/modules/code-editor/markdown/MarkdownPreviewImage';
import MarkdownPreviewLink from '@/modules/code-editor/markdown/MarkdownPreviewLink';
import { normalizeLatexDelimiters } from '@/shared/latexDelimiters';

type MarkdownPreviewProps = {
  content: string;
  /**
   * Where the document's local image references resolve from. Callers with no
   * workspace document to resolve against omit it; those images then show
   * their alternative text.
   */
  imageContext?: MarkdownImageContext | null;
};

// Used when a caller renders markdown without a workspace document: web images
// still load, local paths show their alternative text.
const NO_IMAGE_CONTEXT: MarkdownImageContext = { isExternal: false };

function readArticle(content: string) {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?\n)---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return null;
  const doc = parseDocument(match[1], { logLevel: 'silent' });
  if (doc.errors.length || !isMap(doc.contents)) return null;
  const field = (key: string) => {
    const value = doc.get(key);
    return typeof value === 'string' ? value.trim() : '';
  };
  const tags = doc.get('tags');
  const source = field('source_url');
  const author = field('source_author') || field('source_platform');
  const date = field('published_at') || field('created_at');
  return {
    body: content.slice(match[0].length),
    header: (
      <header className="not-prose mb-6 space-y-3 border-b pb-4 text-sm text-muted-foreground">
        {field('title') && <h1 className="text-2xl font-semibold leading-snug text-foreground">{field('title')}</h1>}
        <div className="flex flex-wrap items-center gap-3">
          {/^https?:\/\//i.test(source)
            ? <a href={source} target="_blank" rel="noopener noreferrer" className="break-all text-blue-600 hover:underline dark:text-blue-400">{author || source}</a>
            : author}
          {date && <time dateTime={date}>{date.split('T')[0]}</time>}
          {isSeq(tags) && tags.items.map((_, index) => {
            const tag = tags.get(index);
            return typeof tag === 'string'
              ? <span key={index} className="rounded-full bg-muted px-2 py-1 text-xs">{tag}</span> : null;
          })}
        </div>
        <details>
          <summary className="cursor-pointer text-xs">YAML</summary>
          <pre className="mt-2 overflow-auto rounded bg-muted p-3 text-xs">{match[1]}</pre>
        </details>
      </header>
    ),
  };
}

function ArticleVideo({ src, label }: { src: string; label: string }) {
  // Keep the remote video unmounted until the reader requests playback.
  const [playing, setPlaying] = useState(false);
  return playing
    ? <video className="w-full rounded-lg" controls playsInline autoPlay src={src} />
    : <button type="button" aria-label={label} className="mr-2 inline-flex rounded-full bg-muted p-2 align-middle"
        onClick={() => setPlaying(true)}><Play size={16} /></button>;
}

// Build only native disclosure elements. Other HTML stays literal, as do
// code examples. Keep the original siblings if the tags are unbalanced.
function rehypeDetails() {
  return function groupDetails(parent: Root | Element) {
    const result: Root['children'] = [];
    const stack: Element[] = [];
    const children = () => stack.at(-1)?.children ?? result;
    for (const node of parent.children) {
      if (node.type !== 'raw') {
        if (node.type === 'element') groupDetails(node);
        children().push(node);
        continue;
      }
      for (const part of node.value.split(/(<details(?:\s+open)?\s*>|<\/details\s*>|<\/?summary\s*>)/gi)) {
        if (!part) continue;
        const tag = /^<(\/?)(details|summary)(\s+open)?\s*>$/i.exec(part);
        if (!tag) {
          children().push({ type: 'text', value: part });
          continue;
        }
        const tagName = tag[2].toLowerCase();
        if (tag[1]) {
          if (stack.pop()?.tagName !== tagName) return;
        } else {
          const element: Element = {
            type: 'element', tagName, properties: tag[3] ? { open: true } : {}, children: [],
          };
          children().push(element);
          stack.push(element);
        }
      }
    }
    if (!stack.length) parent.children = result;
  };
}

const markdownPreviewComponents: Components = {
  code: MarkdownCodeBlock,
  summary: ({ children }) => <summary className="cursor-pointer font-semibold">{children}</summary>,
  p: ({ node, children }) => {
    const link = node?.children.length === 1 ? node.children[0] : null;
    if (link?.type === 'element' && link.tagName === 'a' && link.children.length === 1
      && link.children[0].type === 'text') {
      const href = link.properties.href;
      if (typeof href === 'string' && /^https:\/\/[^/?#]+\/[^?#]*\.mp4(?:[?#].*)?$/i.test(href)) {
        return <p><ArticleVideo key={href} src={href} label={link.children[0].value || href} />{children}</p>;
      }
    }
    return <p>{children}</p>;
  },
  // MarkdownCodeBlock renders its own highlighted <pre>; passthrough prevents a
  // second Typography-styled <pre> shell from framing it.
  pre: ({ children }) => <>{children}</>,
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-4 border-gray-300 pl-4 italic text-gray-600 dark:border-gray-600 dark:text-gray-400">
      {children}
    </blockquote>
  ),
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="min-w-full border-collapse border border-gray-200 dark:border-gray-700">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-gray-50 dark:bg-gray-800">{children}</thead>,
  th: ({ children }) => (
    <th className="border border-gray-200 px-3 py-2 text-left text-sm font-semibold dark:border-gray-700">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border border-gray-200 px-3 py-2 align-top text-sm dark:border-gray-700">{children}</td>
  ),
};

/** Used by CodeEditorSurface inside code-editor to render markdown source as formatted preview output. */
export default function MarkdownPreview({ content, imageContext = null }: MarkdownPreviewProps) {
  const article = useMemo(() => readArticle(content), [content]);
  const markdownBody = article?.body ?? content;
  // remark-math only knows `$$`; rewrite TeX delimiters `\(…\)` and `\[…\]` to match chat rendering.
  const normalizedBody = useMemo(() => normalizeLatexDelimiters(markdownBody), [markdownBody]);
  const remarkPlugins = useMemo(() => [remarkGfm, [remarkMath, { singleDollarTextMath: false }]] as any, []);
  const hasDetails = /<details(?:\s+open)?\s*>/i.test(content);
  const rehypePlugins = useMemo(() => hasDetails ? [rehypeDetails, rehypeKatex] : [rehypeKatex], [hasDetails]);
  const components = useMemo<Components>(
    () => ({
      ...markdownPreviewComponents,
      a: ({ node: _node, ...props }) => (
        <MarkdownPreviewLink {...props} context={imageContext ?? NO_IMAGE_CONTEXT} />
      ),
      img: ({ node: _node, ...props }) => (
        <MarkdownPreviewImage {...props} context={imageContext ?? NO_IMAGE_CONTEXT} />
      ),
    }),
    [imageContext],
  );

  return (
    <>
      {article?.header}
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={markdownUrlTransform}
      >
        {normalizedBody}
      </ReactMarkdown>
    </>
  );
}
