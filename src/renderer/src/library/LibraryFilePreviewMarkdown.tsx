import type { ReactNode } from 'react';
import { api } from '../api';

export type LoadedFile = {
  path: string;
  content?: string;
  hash?: string;
  bytes: number;
  binary: boolean;
  mimeType?: string;
  data?: string;
};

export const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
export const MARKDOWN_FILE_RE = /\.(md|markdown)$/i;
export const LARGE_TEXT_THRESHOLD = 50_000;

const WORD_RE = /[\u4e00-\u9fff\u3400-\u4dbf]|[A-Za-z0-9_'-]+/g;

export function countTextLines(text: string): number {
  if (!text) return 1;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines += 1;
    } else if (code === 13) {
      lines += 1;
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i += 1;
    }
  }
  return lines;
}

export function countTextWords(text: string): number {
  if (!text) return 0;
  return (text.match(WORD_RE) ?? []).length;
}

export function fileExtensionBadge(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1, dot + 7).toUpperCase();
  }
  return 'FILE';
}

function resolveSafeExternalHref(rawHref: string): string | null {
  try {
    const parsed = new URL(rawHref.trim());
    if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|\[([^\]]+)\]\(((?:[^()]+|\([^()]*\))+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`')) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (match[2] && match[3]) {
      const safeHref = resolveSafeExternalHref(match[3]);
      if (safeHref) {
        const openSafe = (e: { preventDefault: () => void }) => {
          e.preventDefault();
          void api.openExternal(safeHref).catch(() => {});
        };
        nodes.push(
          <a
            key={key++}
            href={safeHref}
            rel="noreferrer"
            onClick={openSafe}
            onAuxClick={(e) => { if (e.button === 1) openSafe(e); }}
          >
            {match[2]}
          </a>,
        );
      } else {
        nodes.push(<span key={key++}>{match[2]}</span>);
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

export function renderInspectorMarkdown(content: string): ReactNode[] {
  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (line.trim().startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={key++}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const body = renderInlineMarkdown(heading[2]);
      blocks.push(
        level === 1 ? (
          <h1 key={key++}>{body}</h1>
        ) : level === 2 ? (
          <h2 key={key++}>{body}</h2>
        ) : (
          <h3 key={key++}>{body}</h3>
        ),
      );
      i += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(<blockquote key={key++}>{renderInlineMarkdown(quoteLines.join(' '))}</blockquote>);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={key++}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={key++}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }
    const para: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,3}\s|```|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    blocks.push(<p key={key++}>{renderInlineMarkdown(para.join(' '))}</p>);
  }
  return blocks;
}
