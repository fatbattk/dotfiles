// Operations every adapter shares: provenance, appending, relating, linking and
// listing. Each write updates the views it can change, under the log lock.
import { loadRegistry, registryPath } from "./registry.ts";
import type { AnnotateEvent, LinkEvent, LogEvent, PrRef, Provenance, RelateEvent, RoundEvent } from "./schema.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { appendEvents, randomId, readLog, stableId } from "./store.ts";
import { changesOf, fold, writeViews } from "./views.ts";
import { prRefsIn } from "./capture.ts";

/** Absent when git is not on PATH; provenance is then empty and rounds resolve to the _inbox project. */
const GIT = Bun.which("git");

function git(cwd: string, ...args: string[]): string | undefined {
	if (!GIT) return undefined;
	const result = Bun.spawnSync([GIT, "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
	return result.exitCode === 0 ? result.stdout.toString().trim() || undefined : undefined;
}

/** `owner/repo` from a git remote URL (ssh or https). */
export function repoFromRemote(url: string): string | undefined {
	const match = url.match(/[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
	return match ? `${match[1]}/${match[2]}` : undefined;
}

/** Repo facts for cwd; every field is absent outside a git checkout. */
export function gitProvenance(cwd: string): Pick<Provenance, "repo" | "repoPath" | "branch" | "worktree"> {
	const worktree = git(cwd, "rev-parse", "--show-toplevel");
	if (!worktree) return {};
	const remote = git(cwd, "remote", "get-url", "origin");
	const branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
	return {
		...(remote && repoFromRemote(remote) ? { repo: repoFromRemote(remote) } : {}),
		repoPath: git(cwd, "rev-parse", "--show-prefix")?.replace(/\/$/, "") ?? "",
		...(branch && branch !== "HEAD" ? { branch } : {}),
		worktree,
	};
}

/**
 * Appends, then rewrites only the views the written events can change, judged
 * against the log both with and without them. The registry's hash is the
 * views' stamp: editing it reassigns projects, so the next write rebuilds every
 * view. So does a write whose previous render failed after its append, since
 * the views then lag the log the update starts from.
 */
export function write(events: LogEvent[]): LogEvent[] {
	return appendEvents(events, (log, fresh) => {
		const registry = loadRegistry();
		const from = log.length - fresh.length;
		writeViews(fold(log, registry), undefined, String(Bun.hash(JSON.stringify(registry))), {
			changes: changesOf(fresh),
			before: fold(log.slice(0, from), registry),
			from,
			to: log.length,
		});
	});
}

/** Ids among `ids` with no round in the log. */
export function missingRounds(ids: string[]): string[] {
	const known = new Set(readLog().flatMap(event => (event.type === "round" ? [event.id] : [])));
	return ids.filter(id => !known.has(id));
}

function requireRounds(ids: string[]): void {
	const missing = missingRounds(ids);
	if (missing.length > 0) throw new Error(`Unknown round id(s): ${missing.join(", ")}. Use decision_list to find ids.`);
}

export function relateEvent(round: string, relation: RelateEvent["relation"], target: string, by: string): RelateEvent {
	return { v: SCHEMA_VERSION, type: "relate", id: randomId("e"), at: new Date().toISOString(), round, relation, target, by };
}

export interface RecordParams {
	question: string;
	options?: string[];
	recommended?: string[];
	picked?: string[];
	other_text?: string;
	note?: string;
	recommendation_rationale?: string;
	decision_rationale?: string;
	header?: string;
	project?: string;
	supersedes?: string;
	parent?: string;
}

/** A decision the agent records itself: one settled in chat, or any harness without a capture hook. */
export function recordDecision(params: RecordParams, provenance: Provenance): { round: RoundEvent; written: boolean } {
	const references = [params.supersedes, params.parent].filter((id): id is string => Boolean(id));
	if (references.length > 0) requireRounds(references);
	const options = params.options ?? [];
	const round: RoundEvent = {
		v: SCHEMA_VERSION,
		type: "round",
		id: randomId("r"),
		at: new Date().toISOString(),
		kind: options.length > 0 ? "prose" : "question",
		question: params.question,
		options: options.map(label => ({ label })),
		recommended: params.recommended ?? [],
		preselected: [],
		picked: params.picked ?? [],
		outcome: (params.picked?.length ?? 0) > 0 || params.other_text ? "submitted" : "skipped",
		provenance,
	};
	if (params.project) round.project = params.project;
	if (params.header) round.header = params.header;
	if (params.other_text) round.otherText = params.other_text;
	if (params.note) round.notes = [{ option: params.picked?.[0] ?? "", chosen: true, text: params.note }];
	if (params.recommendation_rationale) round.recommendationRationale = params.recommendation_rationale;
	if (params.decision_rationale) round.decisionRationale = params.decision_rationale;
	const events: LogEvent[] = [round];
	if (params.supersedes) events.push(relateEvent(round.id, "supersedes", params.supersedes, provenance.harness));
	if (params.parent) events.push(relateEvent(round.id, "parent", params.parent, provenance.harness));
	return { round, written: write(events).length > 0 };
}

export function relate(round: string, relation: RelateEvent["relation"], target: string, by: string): RelateEvent {
	if (round === target) throw new Error("A round cannot relate to itself.");
	requireRounds([round, target]);
	const event = relateEvent(round, relation, target, by);
	write([event]);
	return event;
}

export interface AnnotateParams {
	round: string;
	recommendation_rationale?: string;
	decision_rationale?: string;
}

export function annotate(params: AnnotateParams, by: string): AnnotateEvent {
	if (!params.recommendation_rationale && !params.decision_rationale) throw new Error("Pass recommendation_rationale or decision_rationale.");
	requireRounds([params.round]);
	const event: AnnotateEvent = { v: SCHEMA_VERSION, type: "annotate", id: randomId("e"), at: new Date().toISOString(), round: params.round, by };
	if (params.recommendation_rationale) event.recommendationRationale = params.recommendation_rationale;
	if (params.decision_rationale) event.decisionRationale = params.decision_rationale;
	write([event]);
	return event;
}

export function link(rounds: string[], target: { pr_url?: string; issue?: string }, by: string): LinkEvent {
	if (rounds.length === 0) throw new Error("Pass at least one round id.");
	requireRounds(rounds);
	let pr: PrRef | undefined;
	if (target.pr_url) {
		[pr] = prRefsIn(target.pr_url, loadRegistry().pr_hosts);
		if (!pr) throw new Error(`Not a PR URL on github.com or a pr_hosts domain in ${registryPath()}: ${target.pr_url}`);
	}
	if (!pr && !target.issue) throw new Error("Pass pr_url or issue.");
	const event: LinkEvent = { v: SCHEMA_VERSION, type: "link", id: randomId("e"), at: new Date().toISOString(), rounds, by };
	if (pr) event.pr = pr;
	if (target.issue) event.issue = target.issue;
	write([event]);
	return event;
}

/**
 * A PR this session just created. Links the session's unlinked rounds made on
 * the same repo and branch (exact: this session made both), and records the PR
 * so the views can suggest other sessions' rounds from that branch.
 */
export function onPrCreated(pr: PrRef, session: string, repo: string | undefined, branch: string | undefined): number {
	const log = readLog();
	const linked = new Set(log.flatMap(event => (event.type === "link" && event.pr ? event.rounds : [])));
	const rounds = log.flatMap(event =>
		event.type === "round" &&
		!linked.has(event.id) &&
		event.provenance.session === session &&
		event.provenance.repo?.toLowerCase() === repo?.toLowerCase() &&
		event.provenance.branch === branch
			? [event.id]
			: [],
	);
	const events: LogEvent[] = [
		{ v: SCHEMA_VERSION, type: "pr_seen", id: stableId("e", "pr_seen", pr.url, session), at: new Date().toISOString(), pr, repo, branch, session },
	];
	if (rounds.length > 0) {
		events.push({ v: SCHEMA_VERSION, type: "link", id: stableId("e", "link", pr.url, session), at: new Date().toISOString(), rounds, pr, by: "pr-watcher" });
	}
	write(events);
	return rounds.length;
}

/** Recent rounds as text lines, newest first, so an agent can reference ids. */
export function list(params: { project?: string; limit?: number }): string {
	const folded = fold(readLog(), loadRegistry());
	const decisionOf = new Map<string, string>();
	for (const decision of folded.decisions) for (const round of decision.members) decisionOf.set(round.id, decision.id);
	const rounds = [...folded.rounds.values()]
		.filter(round => !params.project || folded.projectOf(round) === params.project)
		.sort((a, b) => b.at.localeCompare(a.at))
		.slice(0, params.limit ?? 20);
	if (rounds.length === 0) return "No rounds recorded.";
	return rounds
		.map(round => {
			const answer = round.outcome === "submitted" ? [...round.picked, ...(round.otherText ? [`"${round.otherText}"`] : [])].join(", ") : round.outcome;
			const decision = decisionOf.get(round.id);
			return `${round.id} [${folded.projectOf(round)}]${decision && decision !== round.id ? ` (decision ${decision})` : ""} ${round.at.slice(0, 16)} ${round.question} → ${answer}`;
		})
		.join("\n");
}
