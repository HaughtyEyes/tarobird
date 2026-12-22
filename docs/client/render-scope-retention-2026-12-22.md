# Render scope retention — 2026-12-22

## Problem

The desktop renderer kept growing while the App stayed open. On one Mac it used
2.4 GB after 25 hours, with a recorded peak of 5.4 GB, almost all of it small
JavaScript objects.

`Workspace` memoized functions such as `rowAnchor`, `openWorkbench` and
`openWorkspaceTool` inside the component. A function written there keeps that
render's whole scope alive. When two of them are replaced at different times,
each new scope holds an older function, which holds its own older scope, back to
the first render. Heap snapshots showed exactly this alternating chain. It
retained every earlier message list and the rows of every chat left behind.

## Change

These functions are now created in `client/src/workspace-callbacks.ts` from
explicit arguments, with the same dependencies as before. They can no longer
reach a render scope. Functions that belong to one conversation, such as the
workbench error report and the file preview check, still use the conversation
they were created for. Memoized functions with no dependencies may stay in the
component: they keep one early render, not a growing chain.

## Evidence

Isolated Hub, synthetic chats, headless Chromium, 48 seconds, after a forced
collection. `8cc71cbf` compared with this change:

| Scenario | Before | After |
| --- | ---: | ---: |
| Live heap, open chat with a running reply | 35.4 → 61.7 MB | 33.3 → 35.2 MB |
| Live heap, opening run details repeatedly | 35.5 → 60.8 MB | 34.1 → 39.3 MB |
| DOM nodes, about 190 conversation switches | 8,000 → 36,772 | 2,657 → 3,006 |

This is a renderer fix. It was not measured in an installed App, and the share
of the 2.4 GB it accounts for is unknown until then. CPU use did not change
measurably. The CLI and Host are not affected.

## Regression coverage

- `client/tests/workspace-callbacks.test.ts` rejects a memoized function with
  dependencies written inside `App.tsx`, and covers the extracted functions.
- `client/e2e/render-scope-retention.spec.ts` counts the `Workspace` scopes still
  alive after a collection, at desktop and phone widths. Before the change they
  rose to about 165; now they stay between 6 and 14.
