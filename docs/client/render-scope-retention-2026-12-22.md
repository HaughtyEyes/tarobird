# Render scope retention — 2026-12-22

## Problem

The desktop renderer kept growing while the App stayed open. On one Mac it used
2.4 GB after 25 hours, with a recorded peak of 5.4 GB, almost all of it small
JavaScript objects.

`Workspace` memoized functions such as `rowAnchor`, `openWorkbench` and
`openWorkspaceTool` inside the component. Functions written there share one
scope per render, holding every value that any of them uses. When two of them
are replaced at different times, a new scope can hold an older function, which
holds its own older scope. Heap snapshots showed this alternating chain, mostly
through `openWorkspaceTool` and `rowAnchor`, with old message lists and rows of
chats left behind. Not every local value or every render is kept: only what the
chain reaches.

A review the same day found the same pattern in two more components:

- The files panel, through `openInAnotherApp` and `getEffectiveEntries`, when
  files keep changing. It also held the renders of its parent, and closing the
  side panel did not release them.
- The Team work canvas, wherever two memoized functions could each be replaced
  without the other. Host updates, the permission check every eight seconds,
  zooming, moving a node and saving each replace a different set. Heap snapshots
  showed `effectiveNodeStatus` alternating with `edgeLabel`, and
  `effectiveEdgeStatus` with `openWaitingNode`, while no Host changed at all.

## Change

These functions are now created in `client/src/workspace-callbacks.ts` from
explicit arguments, so they no longer capture a render scope. Dependencies are
the same as before, except that `toggleWorkspace` now names only the stable
`designOpener.revoke`. Their arguments, such as refs and controllers, can still
lead to other objects. Functions that belong to one conversation, such as the
workbench error report and the file preview check, still use the conversation
they were created for. Memoized functions with no dependencies may stay in the
component: they normally keep one early render, not a growing chain.

In the files panel and the canvas, functions whose identity nothing uses are now
plain functions. Those that an effect or the opener compares come from
`client/src/teamwork/canvas-callbacks.ts`. Some memoized functions remain in
those two components. The combinations measured below stay level; that is not a
proof that no other combination exists.

## Evidence

Isolated Hub, synthetic chats, headless Chromium, 48 seconds, after a forced
collection. `8cc71cbf` compared with `c7dd2f06`:

| Scenario | Before | After |
| --- | ---: | ---: |
| Live heap, open chat with a running reply | 35.4 → 61.7 MB | 33.3 → 35.2 MB |
| Live heap, opening run details repeatedly | 35.5 → 60.8 MB | 34.1 → 39.3 MB |
| DOM nodes, about 190 conversation switches | 8,000 → 36,772 | 2,657 → 3,006 |

Renders still reachable after a forced collection, same browser test on
`c7dd2f06` and on this follow-up. Each arrow is 14 rounds:

| Scenario | Before | After |
| --- | ---: | ---: |
| Files panel, file changed and previewed each round | 13 → 40 → 67 | 6 → 7 → 5 |
| `Workspace` during the same rounds | 18 → 32 → 50 | 12 → 12 → 12 |
| Canvas, a message and a zoom | 6 → 31 → 59 | 6 → 5 → 5 |
| Canvas, a message and a pan | 7 → 34 → 62 | 6 → 6 → 6 |
| Canvas, a message, an edit and a save | 7 → 38 → 66 | 6 → 10 → 12 |
| Canvas, a permission check and a zoom | 6 → 32 → 60 | 6 → 6 → 6 |
| Canvas, a permission check and a pan | 7 → 34 → 62 | 6 → 6 → 6 |
| Canvas, a permission check and a moved node | 6 → 36 → 64 | 6 → 10 → 10 |

A message with a moved node, and a permission check with a save, were level
before and after.

This is a renderer fix. It was not measured in an installed App, and the share
of the 2.4 GB it accounts for is unknown until then. CPU use did not change
measurably. The CLI and Host are not affected.

## Regression coverage

- `client/tests/workspace-callbacks.test.ts` rejects a memoized function with
  dependencies written inside `App.tsx`. The files panel and the canvas have a
  list of accepted ones with their exact dependencies, so a new entry, a changed
  dependency or a stale entry fails. The check in `client/tests/retained-scopes.ts`
  reads syntax only and is not an escape analysis.
- `client/e2e/render-scope-retention.spec.ts` counts the renders still alive after
  a collection: chats at desktop and phone widths, the files panel, and four
  canvas gestures, each paired with messages and with the permission check.
  Chats rose to about 165 before the first change; the runs since stayed below
  16, and the test allows 24. Counts of a mounted component must be above zero,
  and the chat and canvas tests also keep functions on purpose to prove that the
  probe sees retention.

## Not covered

- `use-workbench.ts` keeps one controller for every conversation whose workbench
  was opened, until the connection changes. Its cost was not measured.
- `FocusCardContent` in `TeamworkInlineQuestionsDrawer.tsx` memoizes functions
  with different dependencies. No growth was shown, and it was not measured.
