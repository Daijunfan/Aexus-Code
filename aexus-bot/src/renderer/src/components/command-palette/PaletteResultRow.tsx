import { memo } from 'react';
import { sliceUtf16Safe } from '../../chat/utf16Safe';
import { ChannelAvatar } from '../ChannelAvatar';
import { Icon } from '../Icon';
import { MessageListAvatar } from '../MessageListAvatar';
import type { CommandItem, CommandSection } from './paletteScoring';

export function HighlightMatch({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const directIdx = lower.indexOf(q);
  if (directIdx >= 0 && text.length === lower.length) {
    return (
      <>
        {sliceUtf16Safe(text, 0, directIdx)}
        <mark className="spotlight-match">{sliceUtf16Safe(text, directIdx, directIdx + q.length)}</mark>
        {sliceUtf16Safe(text, directIdx + q.length)}
      </>
    );
  }
  const textChars = Array.from(text);
  const qChars = Array.from(q);
  const matched = new Set<number>();
  let qi = 0;
  for (let i = 0; i < textChars.length && qi < qChars.length; i++) {
    if (textChars[i].toLowerCase() === qChars[qi]) {
      matched.add(i);
      qi++;
    }
  }
  if (qi < qChars.length) return <>{text}</>;
  const parts: Array<{ str: string; hit: boolean }> = [];
  for (let i = 0; i < textChars.length; i++) {
    const hit = matched.has(i);
    const last = parts[parts.length - 1];
    if (last && last.hit === hit) last.str += textChars[i];
    else parts.push({ str: textChars[i], hit });
  }
  return (
    <>
      {parts.map((part, idx) =>
        part.hit ? (
          <mark key={idx} className="spotlight-match">
            {part.str}
          </mark>
        ) : (
          <span key={idx}>{part.str}</span>
        ),
      )}
    </>
  );
}

export const PaletteResultRow = memo(function PaletteResultRow({
  id,
  section,
  item,
  flatIndex,
  isActive,
  query,
  onHoverIndex,
  onExecute,
}: {
  id: string;
  section: CommandSection;
  item: CommandItem;
  flatIndex: number;
  isActive: boolean;
  query: string;
  onHoverIndex: (index: number) => void;
  onExecute: (item: CommandItem) => void;
}) {
  return (
    <button
      key={`${section}:${item.id}`}
      id={id}
      type="button"
      role="option"
      aria-selected={isActive}
      data-active={isActive ? 'true' : undefined}
      data-spotlight-item={item.id}
      className="spotlight-row"
      onMouseEnter={() => onHoverIndex(flatIndex)}
      onClick={() => onExecute(item)}
    >
      <span className="spotlight-row-leading" aria-hidden="true">
        {item.employee ? (
          <span className="spotlight-avatar">
            <MessageListAvatar
              employeeId={item.employee.id}
              engine={item.employee.engine}
              avatar={item.employee.avatar ?? (item.employee.engine === 'codex' ? 'robot' : 'cat')}
              color={item.employee.color}
              state={item.employeeState ?? 'idle'}
            />
          </span>
        ) : item.channel ? (
          <span className="spotlight-avatar">
            <ChannelAvatar
              kind={item.channel.kind}
              avatar={item.channel.avatar}
              name={item.channel.name}
            />
          </span>
        ) : item.swatch ? (
          <span className="spotlight-swatch" style={{ background: item.swatch }} />
        ) : item.emoji ? (
          <span className="spotlight-icon-badge spotlight-emoji-badge">{item.emoji}</span>
        ) : (
          <span className="spotlight-icon-badge">
            <Icon name={item.icon ?? 'terminal'} />
          </span>
        )}
      </span>
      <span className="spotlight-row-copy">
        <strong>
          <HighlightMatch text={item.title} query={query} />
        </strong>
        {item.subtitle && <small>{item.subtitle}</small>}
        {item.snippet && (
          <span className="spotlight-snippet">
            <HighlightMatch text={item.snippet} query={query} />
          </span>
        )}
      </span>
      {item.badge && (
        <span className="spotlight-badge" data-tone={item.badgeTone ?? 'accent'}>
          {item.badge}
        </span>
      )}
      {item.shortcut ? (
        <kbd className="spotlight-kbd">{item.shortcut}</kbd>
      ) : isActive ? (
        <kbd className="spotlight-enter-hint" aria-hidden="true">
          ↵
        </kbd>
      ) : null}
    </button>
  );
});
