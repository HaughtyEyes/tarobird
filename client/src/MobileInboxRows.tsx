import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { InboxRow } from './conversation-inbox.js';

// Small sections are cheaper to render directly. For long sections keep a
// screenful on either side so that a fling doesn't expose the spacers.
const threshold = 40;
const overscan = 8;
const initial = { start: 0, end: 24, height: 60 };

type RenderRow = (row: InboxRow) => ReactNode;

// Scrolling one row should not rebuild all overlapping avatars and previews.
const RowView = memo(function RowView({ row, renderRow }: { row: InboxRow; renderRow: RenderRow }) {
  return renderRow(row);
});

/** Only window the expensive row views. Counts, folder membership, bulk
 * selection and ordering always operate on the complete array. Each section
 * may start partway down the same inbox, including during a swipe preview. */
export function MobileInboxRows({ rows, renderRow, list, pinTargets }: {
  rows: InboxRow[];
  renderRow: RenderRow;
  list: boolean;
  pinTargets: ReadonlyMap<string, string>;
}) {
  const root = useRef<HTMLElement | null>(null);
  const [range, setRange] = useState(initial);
  const [keyboard, setKeyboard] = useState(false);
  const [variable, setVariable] = useState(false);
  const count = rows.length;
  const windowed = count > threshold && !keyboard && !variable;
  const start = windowed ? Math.min(range.start, count - 1) : 0;
  const end = windowed ? Math.min(range.end, count) : count;

  // Keep an offscreen pin destination mounted for scrollIntoView. Tab
  // chooses its destination before focus capture can expand the list, so
  // retain both real endpoints in DOM order as well.
  const pin = windowed && pinTargets.size ? rows.findIndex(row => pinTargets.get(row.hostId) === row.conversation.id) : -1;
  const indices: number[] = [];
  if (start > 0) indices.push(0);
  if (pin > 0 && pin < start) indices.push(pin);
  const firstInFlow = indices.length;
  for (let i = start; i < end; i++) indices.push(i);
  if (pin >= end && pin < count - 1) indices.push(pin);
  if (end < count) indices.push(count - 1);

  useLayoutEffect(() => {
    const container = root.current;
    const body = container?.closest<HTMLElement>('.mh-body');
    if (!windowed || !container || !body) return;
    const measure = () => {
      const height = container.children[firstInFlow]?.getBoundingClientRect().height;
      if (!height || !body.clientHeight) return;
      // Density, font scaling and platform can change the actual row height.
      // If rows wrap, retain the normal flow rather than misplacing content.
      const rect = container.getBoundingClientRect();
      const padding = (count - (end - start)) * range.height;
      if (Math.abs(rect.height - padding - (end - start) * height) > 1) {
        setVariable(true);
        return;
      }
      const offset = body.getBoundingClientRect().top - rect.top;
      const first = Math.max(0, Math.min(count - 1, Math.floor(offset / height) - overscan));
      const after = Math.min(count, Math.max(first + 1, Math.ceil((offset + body.clientHeight) / height) + overscan));
      if (first !== start || after !== end || height !== range.height) {
        setRange({ start: first, end: after, height });
      }
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(body);
    resize.observe(container);
    // Collapsing a preceding folder also moves this section.
    const pane = container.closest('.mh-filter-pane');
    if (pane) resize.observe(pane);
    body.addEventListener('scroll', measure, { passive: true });
    return () => {
      body.removeEventListener('scroll', measure);
      resize.disconnect();
    };
  }, [windowed, count, start, end, firstInFlow, range.height, rows]);

  const Row = list ? 'li' : 'div';
  const content = indices.map(index => (
    <Row key={rows[index].key} aria-setsize={list ? count : undefined} aria-posinset={list ? index + 1 : undefined}
      style={index < start || index >= end ? { position: 'absolute', insetInline: 0, top: index * range.height } : undefined}>
      <RowView row={rows[index]} renderRow={renderRow}/>
    </Row>
  ));
  const props = {
    ref: (node: HTMLElement | null) => { root.current = node; },
    style: windowed ? { position: 'relative' as const, paddingBlockStart: start * range.height, paddingBlockEnd: (count - end) * range.height, overflowAnchor: 'none' as const } : undefined,
    // Let Tab traverse all rows, including the ones outside the viewport.
    onFocusCapture: (event: React.FocusEvent) => { if (event.target.matches(':focus-visible')) setKeyboard(true); },
    onBlurCapture: (event: React.FocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget)) setKeyboard(false); },
  };
  return list ? <ul className="mh-list" {...props}>{content}</ul> : <div {...props}>{content}</div>;
}
