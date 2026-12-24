// decision-log record format, version 1. The log is append-only JSONL: one event
// per line. Rounds are never edited; relations and links are later events, and
// views fold the whole log. Other tools may read the log; treat `v` as the
// contract version.

export const SCHEMA_VERSION = 1;

/** Where a round was captured. Provenance only: never used to group rounds. */
export interface Provenance {
	/** Agent harness: omp, pi, qlaw, … */
	harness: string;
	/** Surface that showed the question: omp-ask, bb-card, prose, … */
	source: string;
	/** UI host the harness ran under, when known (bb, tui, …). */
	ui?: string;
	session?: string;
	thread?: string;
	cwd?: string;
	/** `owner/repo` of the git remote. */
	repo?: string;
	/** Path of cwd relative to the repo root, `""` at the root. */
	repoPath?: string;
	branch?: string;
	worktree?: string;
	bbProject?: string;
}

export interface RoundOption {
	label: string;
	value?: string;
	description?: string;
}

export interface RoundNote {
	option: string;
	chosen: boolean;
	text: string;
}

export type RoundOutcome = "submitted" | "timed_out" | "skipped";

export interface RoundEvent {
	v: typeof SCHEMA_VERSION;
	type: "round";
	id: string;
	at: string;
	/** Explicit project key. Absent: resolved from provenance through the registry at read time. */
	project?: string;
	kind: "choice" | "question" | "prose";
	question: string;
	header?: string;
	context?: string;
	options: RoundOption[];
	multi?: boolean;
	/** Labels the asker explicitly recommended. A preselected default is not a recommendation. */
	recommended: string[];
	/** Labels preselected in the form, recorded separately from `recommended`. */
	preselected: string[];
	picked: string[];
	/** Free-text answer that matched no option ("Other", or a typed reply). */
	otherText?: string;
	notes?: RoundNote[];
	/** Why the asker recommended what it did. Explains the recommendation, not the pick: the user may choose otherwise. */
	recommendationRationale?: string;
	/** Why the picked option was adopted, as stated by whoever settled it. Never inferred from the recommendation. */
	decisionRationale?: string;
	outcome: RoundOutcome;
	provenance: Provenance;
}

/** Explicit edge from one round to an earlier one. */
export interface RelateEvent {
	v: typeof SCHEMA_VERSION;
	type: "relate";
	id: string;
	at: string;
	round: string;
	/** supersedes: `round` replaces `target`. parent: `round` is a follow-up asked about `target`. */
	relation: "parent" | "supersedes";
	target: string;
	by: string;
}

export interface PrRef {
	host: string;
	repo: string;
	number: number;
	url: string;
}

/** Confirmed attachment of rounds to a PR or issue. Branch names are never used to infer it. */
export interface LinkEvent {
	v: typeof SCHEMA_VERSION;
	type: "link";
	id: string;
	at: string;
	rounds: string[];
	pr?: PrRef;
	issue?: string;
	by: string;
}

/** Rationale added to a round after capture. Later annotations override earlier ones field by field. */
export interface AnnotateEvent {
	v: typeof SCHEMA_VERSION;
	type: "annotate";
	id: string;
	at: string;
	round: string;
	recommendationRationale?: string;
	decisionRationale?: string;
	by: string;
}

/** A PR observed being created; used only to suggest links for rounds it did not auto-link. */
export interface PrSeenEvent {
	v: typeof SCHEMA_VERSION;
	type: "pr_seen";
	id: string;
	at: string;
	pr: PrRef;
	repo?: string;
	branch?: string;
	session?: string;
}

export type LogEvent = RoundEvent | RelateEvent | LinkEvent | AnnotateEvent | PrSeenEvent;
