# Running a saved Teamwork workflow across hosts

For manual runs with automatic answers or a pause for the owner, update every participating host and the launching App. The owner needs a live connection to each participant at launch. Each host approves the same run plan. The host with the first entry node coordinates execution, even if the original canvas lives elsewhere.

Wait until the App shows that the run has started. You can then close the App. The original storage host can go offline if it has no nodes. You can also start from an unchanged saved copy in the owner's cache while that host is unreachable. Save edits before disconnecting.

- The hosts must be paired with each other, with the required Bot message permissions for each directed handoff. The coordinator must be able to reach each participant. A downstream host must also be able to retrieve the preceding result from its source.
- A connection interruption leaves the affected step waiting. Independent branches can continue. The coordinator resumes its saved graph after restart and looks up the same step receipts. Recovery cannot recreate work an engine itself abandoned.
- Reopen the canvas to view progress. If the storage host was offline, the App synchronizes the run history when it can reach both sides. The original workflow stays in its original location.
- To answer a question, connect to the host running that node. To stop the workflow, connect to the coordinator. Cancellation applies to inputs belonging to that run. A remote cancellation may still be pending if the peer is unreachable.
- Closing the App does not revoke approval. Revoking the initiating device or removing required access can prevent further work. Remote preparations expire after seven days without renewal from their coordinator. Active coordinators renew them hourly. When a run finishes, its coordinator saves the pending cleanup notifications alongside the result. If a notification is lost, the coordinator retries it after reconnecting or restarting without sending the work again.

Watch mode, upstream-assisted questions, retries of failed nodes and launches with older participants still use the App execution path. Keep the App running for these cases.
