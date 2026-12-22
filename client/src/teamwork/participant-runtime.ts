import type { TeamworkNode, TeamworkDetail, TeamworkRun, TeamworkTextReplyInput, TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { refusedBeforeRouting } from "./dispatch-result.js";
import { HubHttpError } from "../http-error.js";
import { orderTeamworkRuns } from "./past-goals.js";
import {
  holdsRun, isParticipantRun, locateParticipantRun, ownsParticipantRoute, participantRoute, planParticipantLaunch, prepareParticipantRun, readParticipantDetail,
  replyParticipantRun, resolveBusyStart, resumeParticipantRun, startParticipantRun, stopParticipantRun, withdrawUnacceptedStart, type ParticipantRoute,
} from "./participant.js";
import {
  mergeTeamworkBindings, mirrorTeamworkRun, readAuthoritativeTeamworkDetail,
  onlineTeamworkConnection, readCachedTeamworkDetail, readTeamworkDetail, stopRemoteTeamworkRun, teamworkOriginKey, teamworkStorageTarget,
  updateTeamworkWorkflow, workflowConfig, type TeamworkStorageTarget,
} from "./storage.js";

function scopeKey(target: TeamworkStorageTarget, workflowId: string) {
  return JSON.stringify([target.key, workflowId]);
}

function active(run: TeamworkRun) {
  return run.status === "running" || run.status === "watching";
}

function sameRun(left: TeamworkRun, right: TeamworkRun) {
  return left.id === right.id && left.workflowId === right.workflowId && left.startedAt === right.startedAt;
}

function sameAttempt(left: TeamworkRun, right: TeamworkRun) {
  return sameRun(left, right) && left.cancellationAttempt === right.cancellationAttempt;
}

function visibleRun(origin: TeamworkRun | undefined, coordinator: TeamworkRun): TeamworkRun {
  if (!origin) return coordinator;
  if (!sameAttempt(origin, coordinator)) return origin;
  if (origin.status === "stopped" && coordinator.status !== "stopped") return origin;
  if ((origin.status === "completed" || origin.status === "failed") && active(coordinator)) return origin;
  if (coordinator.status === "stopped" && origin.status === "stopped" && coordinator.cancellation) return coordinator;
  return (origin.snapshotSequence ?? 0) > (coordinator.snapshotSequence ?? 0) ? origin : coordinator;
}

function sameSnapshot(left: TeamworkRun, right: TeamworkRun): boolean {
  return sameAttempt(left, right) && left.snapshotSequence === right.snapshotSequence && left.status === right.status
    && JSON.stringify(left.cancellation) === JSON.stringify(right.cancellation);
}

// A Host that was away can come back with the run. Ask again, but not on every poll.
const LOCATE_RETRY_MS = 30_000;

function activeParticipantRun(detail: TeamworkDetail): TeamworkRun | undefined {
  return [detail.workflow.latestRun, ...detail.runs].find(run => !!run && active(run) && isParticipantRun(run));
}

type ObservedRun = { route: ParticipantRoute; run: TeamworkRun };
type TrackedWorkflow = { target: TeamworkStorageTarget; workflow: TeamworkWorkflow; route: ParticipantRoute };
type PendingStart = TrackedWorkflow & { id: string; goal: string };

/** Reads the executing Host under the originating workflow's owner scope. */
export class TeamworkParticipants {
  private readonly listedReads = new Map<string, Promise<void>>();
  private readonly questionBindings = new WeakMap<TeamworkRun, { saved: TeamworkNode[]; live: TeamworkNode[] }>();
  private readonly runs = new Map<string, Map<string, ObservedRun>>();
  private readonly pending = new Map<string, PendingStart>();
  private readonly starting = new Set<string>();
  private readonly tracked = new Map<string, TrackedWorkflow>();
  private readonly reads = new Map<string, Promise<TeamworkDetail | undefined>>();
  /** The Host that coordinates each run, whatever the workflow's entry step says now. */
  private readonly homes = new Map<string, { route?: ParticipantRoute; askedAt: number }>();

  constructor(
    private readonly getHosts: () => readonly AdhdHost[],
    private readonly publish: (target: TeamworkStorageTarget, run: TeamworkRun) => void,
  ) {}

  private homeKey(target: TeamworkStorageTarget, run: TeamworkRun) {
    return JSON.stringify([target.key, run.workflowId, run.id]);
  }

  private knownHome(target: TeamworkStorageTarget, run: TeamworkRun): ParticipantRoute | undefined {
    const route = this.homes.get(this.homeKey(target, run))?.route;
    if (route && route.originKey === teamworkOriginKey(target) && ownsParticipantRoute(route, this.getHosts())) return route;
  }

  private rememberHome(target: TeamworkStorageTarget, run: TeamworkRun, route?: ParticipantRoute) {
    const key = this.homeKey(target, run);
    this.homes.delete(key);
    this.homes.set(key, { route, askedAt: Date.now() });
    if (this.homes.size > 100) this.homes.delete(this.homes.keys().next().value!);
  }

  private async findHome(target: TeamworkStorageTarget, run: TeamworkRun, now = false): Promise<ParticipantRoute | undefined> {
    const known = this.knownHome(target, run);
    if (known) return known;
    const asked = this.homes.get(this.homeKey(target, run));
    if (!now && asked && Date.now() - asked.askedAt < LOCATE_RETRY_MS) return;
    this.rememberHome(target, run);
    const route = await locateParticipantRun(run.workflowId, target, this.getHosts, run.id);
    if (route) this.rememberHome(target, run, route);
    return route;
  }

  /** The entry step can move to another Host during a run. Follow the run where
   * it is, without holding up the saved view while other Hosts answer. */
  private async followHome(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, route: ParticipantRoute, run: TeamworkRun) {
    const home = await this.findHome(target, run);
    const key = scopeKey(target, workflow.id);
    if (!home || home.coordinatorKey === home.originKey || home.coordinatorKey === route.coordinatorKey
      || this.pending.has(key) || this.starting.has(key)) return;
    this.tracked.set(key, { target, workflow, route: home });
  }

  private record(target: TeamworkStorageTarget, route: ParticipantRoute, run: TeamworkRun): TeamworkRun {
    const key = scopeKey(target, route.workflowId);
    const runs = this.runs.get(key) ?? new Map<string, ObservedRun>();
    const previous = runs.get(run.id)?.run;
    const next = previous && sameSnapshot(previous, run) ? previous : visibleRun(previous, run);
    runs.set(next.id, { route, run: next });
    if (runs.size > 20) {
      const oldest = [...runs.values()].sort((a, b) => a.run.startedAt - b.run.startedAt)[0];
      if (oldest) runs.delete(oldest.run.id);
    }
    this.runs.set(key, runs);
    const latest = [...runs.values()].sort((a, b) => b.run.startedAt - a.run.startedAt)[0];
    if (next !== previous && latest?.run === next) this.publish(target, next);
    if (this.pending.get(key)?.id === next.id) this.pending.delete(key);
    return next;
  }

  async start(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, goal: string): Promise<TeamworkRun | undefined> {
    const key = scopeKey(target, workflow.id);
    if (this.starting.has(key)) throw new HubHttpError(409, "teamwork_active_run");
    let pending = this.pending.get(key);
    const plan = planParticipantLaunch(workflow, target, this.getHosts());
    this.starting.add(key);
    try {
      if (pending && (!plan || pending.workflow.revision !== workflow.revision || pending.goal !== goal
        || pending.route.coordinatorScope !== plan.route.coordinatorScope)) {
        const withdrawn = await withdrawUnacceptedStart(pending.route, target, this.getHosts, {
          originKey: pending.route.originKey, workflowId: pending.workflow.id, revision: pending.workflow.revision,
          config: workflowConfig(pending.workflow), goal: pending.goal, runId: pending.id,
        }).catch(cause => { throw new Error("teamwork_participant_start_unconfirmed", { cause }); });
        if (!withdrawn || this.pending.get(key) !== pending) throw new Error("teamwork_participant_start_unconfirmed");
        this.pending.delete(key);
        this.tracked.delete(key);
        pending = undefined;
      }
      if (!plan) return;
      const route = plan.route;
      const id = pending?.id ?? `twp_${crypto.randomUUID().replaceAll("-", "")}`;
      if (!pending) {
        const detail = await readAuthoritativeTeamworkDetail(workflow.id, target).catch(error => {
          if (error instanceof HubHttpError && [401, 403, 404].includes(error.status)) throw error;
          return undefined;
        }) ?? readCachedTeamworkDetail(workflow.id, target);
        if (!detail) throw new HubHttpError(0, "teamwork_host_offline");
        if (detail.workflow.revision !== workflow.revision) throw new HubHttpError(409, "teamwork_conflict");
        const activeRuns = detail.runs.filter(active);
        const latest = detail.workflow.latestRun;
        if (latest && active(latest)) activeRuns.push(latest);
        if (activeRuns.length) {
          const prior = activeRuns[0]!;
          if (!isParticipantRun(prior) || !activeRuns.every(run => sameAttempt(prior, run))) throw new HubHttpError(409, "teamwork_active_run");
          // The origin's own record is final for a run it coordinates itself.
          const readLive = async (from?: ParticipantRoute) => from && from.originKey !== from.coordinatorKey
            ? readParticipantDetail(from, target, this.getHosts) : undefined;
          let live = await readLive(route);
          if (!holdsRun(live, prior.id)) live = await readLive(await this.findHome(target, prior, true));
          const current = live?.runs.find(run => sameAttempt(prior, run));
          if (!live || !current || live.runs.some(active) || activeRuns.some(run => active(visibleRun(run, current)))) {
            throw new HubHttpError(409, "teamwork_active_run");
          }
          if (onlineTeamworkConnection(target)) {
            const receipt = await mirrorTeamworkRun(current, target);
            if (!receipt || !sameAttempt(current, receipt) || active(receipt)) throw new HubHttpError(409, "teamwork_active_run");
          }
        }
      }
      const body = { originKey: route.originKey, workflowId: workflow.id, revision: workflow.revision, config: workflowConfig(workflow), goal, runId: id };
      await prepareParticipantRun(plan, target, this.getHosts, body);
      const tracked = { target, workflow, route };
      // A poll can settle the old ID while peers are preparing. Do not put it
      // back into pending or send another request for a known run.
      const observedRun = () => {
        const seen = this.runs.get(key)?.get(id);
        if (seen && seen.route.coordinatorScope === route.coordinatorScope &&
            teamworkOriginKey(target) === route.originKey && ownsParticipantRoute(route, this.getHosts())) {
          // Only this Host was ever asked to start this ID.
          this.rememberHome(target, seen.run, route);
          return seen.run;
        }
      };
      const prepared = pending && observedRun();
      if (prepared) return prepared;
      if (!pending) this.pending.set(key, { ...tracked, id, goal });
      this.tracked.set(key, tracked);
      let run: TeamworkRun;
      try {
        run = await startParticipantRun(route, target, this.getHosts, body);
      } catch (error) {
        const sealed = error instanceof HubHttpError && error.status === 409 && error.code === "teamwork_consent_expired";
        const rejected = refusedBeforeRouting(error) || (error instanceof HubHttpError &&
          ((error.status >= 400 && error.status < 500 && error.status !== 408) || error.code === "teamwork_participant_offline"));
        // Only /start checks a missing Bot before creating the coordinator
        // plan. A peer's /prepare failure cannot settle an earlier start.
        const missingBot = error instanceof HubHttpError && error.status === 404 && error.code === "bot_not_found";
        const busy = error instanceof HubHttpError && error.status === 409 && error.code === "teamwork_active_run";
        const observed = observedRun();
        if (observed) return observed;
        const resolution = pending && busy
          ? await resolveBusyStart(route, target, this.getHosts, body).catch(() => undefined)
          : undefined;
        // A poll can also win while the coordinator checks admission.
        const recovered = observedRun();
        if (recovered) return recovered;
        if (sealed || missingBot || resolution === "withdrawn" || (!pending && rejected)) {
          if (this.pending.get(key)?.id === id) {
            this.pending.delete(key);
            this.tracked.delete(key);
          }
          throw error;
        }
        if (!resolution) throw new Error("teamwork_participant_start_unconfirmed", { cause: error });
        run = resolution;
      }
      const accepted = this.record(target, route, run);
      this.rememberHome(target, accepted, route);
      // Leave the origin an identifier to recover before the next watch tick.
      // A failed mirror must never turn a successful start into a second launch.
      if (route.originKey !== route.coordinatorKey && onlineTeamworkConnection(target)) {
        void mirrorTeamworkRun(accepted, target).catch(() => undefined);
      }
      return accepted;
    } finally {
      this.starting.delete(key);
    }
  }

  /** A mobile viewer can read the live coordinator without starting a sync job,
   * updating bindings, mirroring runs or sending cancellation requests. */
  async observe(target: TeamworkStorageTarget, workflow: TeamworkWorkflow): Promise<TeamworkDetail | undefined> {
    const origin = await readAuthoritativeTeamworkDetail(workflow.id, target);
    if (!origin) return;
    const live = activeParticipantRun(origin);
    const route = (live && this.knownHome(target, live)) ?? participantRoute(origin.workflow, target, this.getHosts());
    if (!route) return origin;
    const detail = route.originKey === route.coordinatorKey ? undefined
      : await readParticipantDetail(route, target, this.getHosts).catch(() => undefined);
    if (live && holdsRun(detail, live.id)) this.rememberHome(target, live, route);
    else if (live) void this.findHome(target, live).catch(() => undefined);
    if (route.originKey === route.coordinatorKey) return origin;
    if (teamworkOriginKey(target) !== route.originKey) return;
    if (!detail || !ownsParticipantRoute(route, this.getHosts())) return origin;
    const byId = new Map(origin.runs.map(run => [run.id, run]));
    const latest = origin.workflow.latestRun;
    if (latest && !byId.has(latest.id)) byId.set(latest.id, latest);
    const bindings = mergeTeamworkBindings(origin.workflow, workflowConfig(origin.workflow), detail.workflow);
    for (const run of detail.runs) {
      const selected = visibleRun(byId.get(run.id), run);
      byId.set(run.id, selected);
      if (bindings && selected === run && active(run)) this.questionBindings.set(run, { saved: origin.workflow.nodes, live: bindings.nodes });
    }
    const runs = orderTeamworkRuns([...byId.values()], undefined, workflow.id).slice(0, 20);
    return { workflow: { ...origin.workflow, latestRun: runs[0] }, runs };
  }

  // Resolve cards only for this exact observed snapshot. Never save the
  // coordinator's hidden configuration or override subsequent editor changes.
  questionNodes(nodes: TeamworkNode[], run?: TeamworkRun): TeamworkNode[] {
    const bound = run && this.questionBindings.get(run);
    if (!bound) return nodes;
    return nodes.map(node => {
      if (node.kind !== "bot" || !run?.nodeStates[node.id]?.pendingApproval) return node;
      const original = bound.saved.find(item => item.id === node.id);
      if (!original || original.conversationId !== node.conversationId) return node;
      const match = bound.live.find(item => item.id === node.id && item.kind === node.kind &&
        item.botId === node.botId && item.hostPublicKey === node.hostPublicKey);
      return match?.conversationId ? { ...node, conversationId: match.conversationId, conversationTitle: match.conversationTitle } : node;
    });
  }

  /** Resume tracking on a fresh App without opening an editor. Never modify
   * bindings or initiate a cancellation from a background list read. */
  async reconcileListedRun(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, current: () => boolean) {
    const prior = workflow.latestRun;
    if (!prior || !active(prior) || !isParticipantRun(prior) || !current()) return;
    const origin = onlineTeamworkConnection(target);
    if (!origin) return;
    const route = this.knownHome(target, prior) ?? participantRoute(workflow, target, this.getHosts());
    if (!route || route.originKey === route.coordinatorKey) {
      if (route) void this.findHome(target, prior).catch(() => undefined);
      return;
    }
    const key = JSON.stringify([origin.sessionEpoch, target.key, route.coordinatorScope, workflow.id, prior.id, prior.cancellationAttempt]);
    const reading = this.listedReads.get(key);
    if (reading) return reading;
    const result = this.syncListedRun(target, route, prior, current).finally(() => this.listedReads.delete(key));
    this.listedReads.set(key, result);
    return result;
  }

  private async syncListedRun(target: TeamworkStorageTarget, route: ParticipantRoute, prior: TeamworkRun, current: () => boolean) {
    const detail = await readParticipantDetail(route, target, this.getHosts);
    const run = detail?.runs.find(item => sameAttempt(prior, item));
    if (!holdsRun(detail, prior.id)) void this.findHome(target, prior).catch(() => undefined);
    if (!run || !current() || visibleRun(prior, run) !== run || sameSnapshot(prior, run)) return;
    const receipt = await mirrorTeamworkRun(run, target);
    if (receipt && sameAttempt(receipt, prior) && current() && ownsParticipantRoute(route, this.getHosts())) {
      this.record(target, route, receipt);
    }
  }

  read(target: TeamworkStorageTarget, workflow: TeamworkWorkflow): Promise<TeamworkDetail | undefined> {
    const key = scopeKey(target, workflow.id);
    const route = this.tracked.get(key)?.route ?? participantRoute(workflow, target, this.getHosts());
    if (!route) return readTeamworkDetail(workflow.id, target);
    const pending = this.reads.get(key);
    if (pending) return pending;
    const reading = this.refresh(target, workflow, route).then(detail => {
      const live = detail && activeParticipantRun(detail);
      if (live) void this.followHome(target, workflow, route, live).catch(() => undefined);
      return detail;
    }).finally(() => {
      if (this.reads.get(key) === reading) this.reads.delete(key);
    });
    this.reads.set(key, reading);
    return reading;
  }

  private async refresh(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, route: ParticipantRoute): Promise<TeamworkDetail | undefined> {
    const key = scopeKey(target, workflow.id);
    if (route.originKey === route.coordinatorKey) {
      const origin = await readTeamworkDetail(workflow.id, target);
      if (teamworkOriginKey(target) !== route.originKey) return;
      const known = origin?.runs.filter(isParticipantRun) ?? [];
      for (const run of known) this.record(target, route, run);
      if (!this.pending.has(key)) this.tracked.delete(key);
      return origin;
    }
    const cached = readCachedTeamworkDetail(workflow.id, target);
    if (!cached && !onlineTeamworkConnection(target)) return;
    const [originResult, detail] = await Promise.all([
      readAuthoritativeTeamworkDetail(workflow.id, target).then(origin => ({ origin }), (error: unknown) => ({ origin: undefined, error })),
      readParticipantDetail(route, target, this.getHosts).catch(() => undefined),
    ]);
    const { origin: authoritative } = originResult;
    const error = "error" in originResult ? originResult.error : undefined;
    if (teamworkOriginKey(target) !== route.originKey || (error instanceof HubHttpError && [401, 403, 404].includes(error.status))) {
      this.tracked.delete(key);
      return;
    }
    const origin = authoritative ?? cached;
    if (!origin) return;
    if (!ownsParticipantRoute(route, this.getHosts())) return origin;
    const observed = this.runs.get(key);
    const originById = new Map(origin.runs.map(run => [run.id, run]));
    const latestOrigin = origin.workflow.latestRun;
    if (latestOrigin && !originById.has(latestOrigin.id)) originById.set(latestOrigin.id, latestOrigin);
    const remote = new Map((detail?.runs ?? []).map(run => [run.id, run]));
    for (const run of remote.values()) if (active(run)) this.rememberHome(target, run, route);
    for (const [id, value] of observed ?? []) {
      if (value.route.coordinatorScope === route.coordinatorScope) remote.set(id, visibleRun(value.run, remote.get(id) ?? value.run));
    }
    let needsSync = false;
    for (const [id, snapshot] of remote) {
      const before = originById.get(id);
      if (before && !sameAttempt(before, snapshot)) continue;
      let run = snapshot;
      try {
        const unchanged = before && (before.status === "stopped" || (before.status === run.status
          && (before.snapshotSequence ?? 0) >= (run.snapshotSequence ?? 0)));
        const receipt = authoritative && (unchanged ? before : await mirrorTeamworkRun(run, target));
        if (receipt && !sameAttempt(receipt, run)) {
          originById.set(id, receipt);
          continue;
        }
        if (receipt?.status === "stopped" && active(run)) {
          originById.set(id, receipt);
          try {
            run = await stopParticipantRun(route, target, this.getHosts, run);
          } catch {
            needsSync = true;
            continue;
          }
        }
        if (!receipt) needsSync = true;
      } catch (error) {
        if (!(error instanceof HubHttpError && (error.status === 404 || error.status === 403))) needsSync = true;
      }
      if (teamworkOriginKey(target) !== route.originKey || !ownsParticipantRoute(route, this.getHosts())) return origin;
      originById.set(id, visibleRun(before, this.record(target, route, run)));
      if (active(run)) needsSync = true;
    }
    if ((detail || this.tracked.has(key)) && (needsSync || this.pending.has(key))) {
      this.tracked.set(key, { target, workflow, route });
    } else {
      this.tracked.delete(key);
    }
    const runs = orderTeamworkRuns([...originById.values()], undefined, workflow.id).slice(0, 20);
    const bound = authoritative && detail && remote.has(runs[0]?.id ?? "")
      ? await this.mirrorBindings(target, authoritative.workflow, detail.workflow) : undefined;
    // Hidden copies have their own revisions. Keep editor state tied to the original.
    return { workflow: { ...(bound ?? origin.workflow), latestRun: runs[0] }, runs };
  }

  private async mirrorBindings(target: TeamworkStorageTarget, original: TeamworkWorkflow, copy: TeamworkWorkflow) {
    const config = mergeTeamworkBindings(original, workflowConfig(original), copy);
    if (!config) return;
    // Filling a missing binding is safe. Preserve every explicitly saved conversation.
    const nodes = config.nodes.map((node, index) => original.nodes[index]?.conversationId ? original.nodes[index]! : node);
    if (!nodes.some((node, index) => node.conversationId && !original.nodes[index]?.conversationId)) return;
    return updateTeamworkWorkflow(original.id, original.revision, { ...config, nodes }, target).catch(() => undefined);
  }

  watch(): () => void {
    const refresh = () => {
      const hosts = this.getHosts();
      for (const [key, tracked] of this.tracked) {
        const target = hosts.filter(host => !host.blocked && host.host.state === "ready" && host.connection)
          .map(host => teamworkStorageTarget(host.connection, false)).find(target => target.key === tracked.target.key);
        if (target) void this.read(target, tracked.workflow).catch(() => undefined);
        else this.tracked.delete(key);
      }
    };
    const timer = setInterval(refresh, 2_500);
    return () => clearInterval(timer);
  }

  private routeFor(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun): ParticipantRoute {
    const observed = this.runs.get(scopeKey(target, workflow.id))?.get(run.id);
    const route = this.knownHome(target, run)
      ?? (observed && sameAttempt(observed.run, run) ? observed.route : participantRoute(workflow, target, this.getHosts()));
    if (!route || teamworkOriginKey(target) !== route.originKey) throw new HubHttpError(0, "teamwork_participant_offline");
    return route;
  }

  async stop(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun): Promise<TeamworkRun> {
    // Stopping only a copy would leave the real run working and hide it. The
    // entry step says nothing certain about an earlier run, so never guess.
    const route = await this.findHome(target, run, true);
    if (!route || teamworkOriginKey(target) !== route.originKey) throw new HubHttpError(0, "teamwork_run_host_unknown");
    const stopped = route.originKey === route.coordinatorKey
      ? await stopRemoteTeamworkRun(workflow.id, run.id, target, run.cancellationAttempt)
      : await stopParticipantRun(route, target, this.getHosts, run);
    if (!sameAttempt(stopped, run)) throw new HubHttpError(409, "teamwork_stop_stale");
    this.record(target, route, stopped);
    if (route.originKey !== route.coordinatorKey) {
      this.tracked.set(scopeKey(target, workflow.id), { target, workflow, route });
      void this.read(target, workflow).catch(() => undefined);
    }
    return stopped;
  }

  async resume(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun, nodeId: string) {
    const route = this.routeFor(target, workflow, run);
    const node = run.nodeStates[nodeId];
    if (run.workflowId !== workflow.id || run.status !== "running" || !isParticipantRun(run) || node?.status !== "disconnected") {
      throw new HubHttpError(409, "teamwork_retry_conflict");
    }
    try {
      await resumeParticipantRun(route, target, this.getHosts, run.id, nodeId, node.roundsCompleted + 1);
    } finally {
      void this.read(target, workflow).catch(() => undefined);
    }
  }

  async reply(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun, nodeHostKey: string, input: TeamworkTextReplyInput) {
    const route = this.routeFor(target, workflow, run);
    await replyParticipantRun(route, target, this.getHosts, run.id, nodeHostKey, input);
  }

  async flushFailedRun(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun) {
    const origin = await readAuthoritativeTeamworkDetail(workflow.id, target);
    if (!origin) throw new HubHttpError(0, "teamwork_host_offline");
    const existing = origin.runs.find(item => item.id === run.id);
    if (existing && sameSnapshot(existing, run) && existing.status === "failed") return;
    const route = this.routeFor(target, workflow, run);
    if (route.originKey === route.coordinatorKey || !ownsParticipantRoute(route, this.getHosts())) throw new HubHttpError(409, "teamwork_retry_conflict");
    const receipt = await mirrorTeamworkRun(run, target);
    if (!receipt) throw new HubHttpError(0, "teamwork_host_offline");
    if (!sameAttempt(receipt, run) || receipt.status !== "failed" || receipt.snapshotSequence !== run.snapshotSequence) {
      throw new HubHttpError(409, "teamwork_retry_conflict");
    }
  }
}
