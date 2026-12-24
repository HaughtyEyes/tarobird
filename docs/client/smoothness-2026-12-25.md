# Smoother updates, typing and switching (2026-12-25)

The desktop view did about twice the necessary work for each streamed update
and each keystroke. This change removes that work. It changes no feature, no
layout and no Host or CLI behaviour (CLI: not applicable, presentation only).

## Measured

Headless Chromium, production builds, four paired Hosts with synthetic data,
200-message conversations, one Bot streaming eight updates a second. Old
(`5132baa0`) and new ran at the same time, twice; both rounds are shown.

| | Before | After |
|---|---|---|
| Main thread busy while a reply streams | 20.2%, 19.7% | 11.4%, 11.4% |
| Main thread busy while also typing | 42.9%, 43.7% | 18.6%, 19.3% |
| Key press to painted text, median | 16.3 ms, 17.6 ms | 10.4 ms, 10.5 ms |
| Opening another conversation, median | 39.8 ms, 40.7 ms | 20.4 ms, 20.7 ms |

## What was unnecessary

- **`:has()` on a page-wide element.** When any `:has()` was asked of
  `<html>`, `.app-shell` or `.conversation-main`, the browser scheduled a style
  pass over everything below it for every inserted element and every keystroke,
  including rules that only look at direct children (`:has(> .x)`): the walk up
  from the changed element does not stop at the child. Those conditions are now
  attributes: `data-modal-open` (`modal-state.ts`), `data-shell-parts`
  (`shell-parts.ts`), `data-compact-sidebar`, `data-header-actions` and
  `data-desktop-update-card`. `client/tests/page-wide-styles.test.ts` rejects a
  new one. `:has()` on a small element is still fine.
- **Hidden Hosts.** Every visited Host keeps its workspace mounted, and all of
  them rendered for each message on any Host. A hidden one now follows state
  changes at once and catches up on lists and counts about once a second
  (`RetainedWorkspace.tsx`).
- **The sidebar.** Every row rendered for every message. A row now renders for
  its own conversation, topics or Bot (`conversation-list-changes.ts`).
- **Values rebuilt on each render.** Inline context values redrew all their
  readers (`stable-value.ts`). A function that readers call *while drawing*
  needs a field that changes with its answers, as `pinSources` does for pinned
  shortcuts.
- **The composer's measuring field** was added to and removed from the page for
  each keystroke. It now stays.

## Checked

Every element's position, size and layout styles were compared between the two
builds in 55 states (1720, 1250 and 1000 px; details, workspace, side panel,
files, compact and hidden sidebar, search, classic layout, Mac and Windows
title bars, iOS platform rules, phone pages): no difference apart from text
that shows a live latency.

218 browser test files that this change can affect were run. What fails also
fails on `5132baa0`, among them `streaming-restyle-budget.spec.ts`, whose
largest style pass went from 799 to 564 elements (desktop) and from 909 to 813
(phone) against a budget of 400. The rest is inside the streamed message:
`.message` and `.message-body` still use `:has()`.

## Follow-up: conversations inside folders

The earlier sidebar change skipped unchanged list slices. A folder was a
single slice, so one streaming conversation could still redraw every row
inside it. The folder still calculates its order, filter membership and
totals together. Each ordinary inbox row now compares its own data, including
the unread topic to open. Actions follow the current list without capturing a
previous activity map. Bulk selection and the ADHD picker still recompute
their controls on list updates. No Host, CLI or message delivery change.

In isolated Electron windows on macOS and Windows, one synthetic reply in a
50-conversation folder touched 50 distinct rows at the start, during a text
update and at completion on `92687352`. The same three samples each touched
one row after the change. These are render counts, not frame times. Tests
also exercise changing a folded topic target with identical preview text,
pinning, selection, translated host labels and collapsed unread counts
(`conversation-folder-render.test.tsx`).
