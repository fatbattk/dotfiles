import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Registry, resolveProject } from "./registry.ts";
import type { LogEvent, PrRef, RoundEvent } from "./schema.ts";
import { dataDir } from "./store.ts";

export const INBOX = "_inbox";

export interface Decision {
	/** Id of the first round; the decision's stable reference. */
	id: string;
	project: string;
	/** The root round, then each round that replaced the previous one. The last one settles the decision. */
	chain: RoundEvent[];
	/** Every round in the tree: the chain, follow-ups, and their replacements. */
	members: RoundEvent[];
	status: "decided" | "open";
	/** PRs linked to any round in the tree, in link order. The first one introduced the decision. */
	prs: PrRef[];
	issues: string[];
}

export interface Folded {
	rounds: Map<string, RoundEvent>;
	decisions: Decision[];
	/** Replacement chain by the id of the round that starts it. Each round starts or sits in exactly one chain. */
	chains: Map<string, RoundEvent[]>;
	/** Follow-up rounds by the round they were asked about. */
	children: Map<string, RoundEvent[]>;
	/** PRs each round is explicitly linked to. */
	prsOf: Map<string, PrRef[]>;
	/** Unlinked rounds suggested for a PR because the PR was seen created on their branch. */
	suggestions: Map<string, RoundEvent[]>;
	/** PR keys seen created on each `repo\0branch` (lowercased repo); a round there can join or leave their suggestions. */
	prsOnBranch: Map<string, string[]>;
	projectOf: (round: RoundEvent) => string;
}

const prKey = (pr: PrRef) => `${pr.host}/${pr.repo}#${pr.number}`;

export function fold(log: LogEvent[], registry: Registry): Folded {
	const rounds = new Map<string, RoundEvent>();
	const replacedBy = new Map<string, string>();
	const replaces = new Map<string, string>();
	const parentOf = new Map<string, string>();
	const prsOf = new Map<string, PrRef[]>();
	const prOrder = new Map<string, number>();
	const issuesOf = new Map<string, string[]>();
	const seen: Extract<LogEvent, { type: "pr_seen" }>[] = [];

	for (const event of log) {
		switch (event.type) {
			case "round":
				rounds.set(event.id, event);
				break;
			case "relate":
				if (event.round === event.target) break;
				if (event.relation === "supersedes") {
					replacedBy.set(event.target, event.round);
					replaces.set(event.round, event.target);
				} else {
					parentOf.set(event.round, event.target);
				}
				break;
			case "link":
				if (event.pr && !prOrder.has(prKey(event.pr))) prOrder.set(prKey(event.pr), prOrder.size);
				for (const id of event.rounds) {
					if (event.pr) {
						const list = prsOf.get(id) ?? [];
						if (!list.some(pr => prKey(pr) === prKey(event.pr as PrRef))) list.push(event.pr);
						prsOf.set(id, list);
					}
					if (event.issue) issuesOf.set(id, [...(issuesOf.get(id) ?? []), event.issue]);
				}
				break;
			case "annotate": {
				// Rounds stay immutable in the log; the folded copy carries the latest rationale.
				const target = rounds.get(event.round);
				if (!target) break;
				rounds.set(event.round, {
					...target,
					...(event.recommendationRationale ? { recommendationRationale: event.recommendationRationale } : {}),
					...(event.decisionRationale ? { decisionRationale: event.decisionRationale } : {}),
				});
				break;
			}
			case "pr_seen":
				seen.push(event);
				break;
		}
	}

	const projectOf = (round: RoundEvent) => round.project ?? resolveProject(round.provenance, registry) ?? INBOX;
	// A replacement renders in the chain of the round it replaced, never as a root or a follow-up of its own.
	const isReplacement = (id: string) => rounds.has(replaces.get(id) ?? "");

	const childEdges = new Map<string, RoundEvent[]>();
	for (const [child, parent] of parentOf) {
		const childRound = rounds.get(child);
		if (!childRound || !rounds.has(parent) || isReplacement(child)) continue;
		childEdges.set(parent, [...(childEdges.get(parent) ?? []), childRound]);
	}

	// Each round is claimed by the first walk that reaches it, and only claimed edges are kept for rendering,
	// so cycles and stray edges cannot duplicate rounds or recurse forever.
	const chains = new Map<string, RoundEvent[]>();
	const children = new Map<string, RoundEvent[]>();
	const visited = new Set<string>();
	const walk = (start: RoundEvent, members: RoundEvent[]) => {
		const chain: RoundEvent[] = [];
		for (let round: RoundEvent | undefined = start; round && !visited.has(round.id); round = rounds.get(replacedBy.get(round.id) ?? "")) {
			visited.add(round.id);
			chain.push(round);
			members.push(round);
		}
		chains.set(start.id, chain);
		for (const member of chain) {
			for (const child of childEdges.get(member.id) ?? []) {
				if (visited.has(child.id)) continue;
				children.set(member.id, [...(children.get(member.id) ?? []), child]);
				walk(child, members);
			}
		}
	};

	const byAt = [...rounds.values()].sort((a, b) => a.at.localeCompare(b.at));
	const roots = byAt.filter(round => !isReplacement(round.id) && !rounds.has(parentOf.get(round.id) ?? ""));
	const decisions: Decision[] = [];
	// Proper roots first; then any round a cycle left unreached becomes a root, so nothing is dropped.
	for (const root of [...roots, ...byAt]) {
		if (visited.has(root.id)) continue;
		const members: RoundEvent[] = [];
		walk(root, members);
		const chain = chains.get(root.id) as RoundEvent[];
		const final = chain[chain.length - 1];
		const prs: PrRef[] = [];
		const issues: string[] = [];
		for (const member of members) {
			for (const pr of prsOf.get(member.id) ?? []) if (!prs.some(p => prKey(p) === prKey(pr))) prs.push(pr);
			for (const issue of issuesOf.get(member.id) ?? []) if (!issues.includes(issue)) issues.push(issue);
		}
		prs.sort((a, b) => (prOrder.get(prKey(a)) ?? 0) - (prOrder.get(prKey(b)) ?? 0));
		decisions.push({
			id: root.id,
			project: projectOf(root),
			chain,
			members,
			status: final.outcome === "submitted" && (final.picked.length > 0 || final.otherText) ? "decided" : "open",
			prs,
			issues,
		});
	}

	const suggestions = new Map<string, RoundEvent[]>();
	const prsOnBranch = new Map<string, string[]>();
	for (const pr of seen) {
		if (!pr.branch) continue;
		const where = `${pr.repo?.toLowerCase()}\0${pr.branch}`;
		prsOnBranch.set(where, [...(prsOnBranch.get(where) ?? []), prKey(pr.pr)]);
		const matches = byAt.filter(
			round =>
				!prsOf.has(round.id) &&
				round.provenance.branch === pr.branch &&
				round.provenance.repo?.toLowerCase() === pr.repo?.toLowerCase() &&
				round.at <= pr.at,
		);
		if (matches.length > 0) suggestions.set(prKey(pr.pr), matches);
	}

	return { rounds, decisions, chains, children, prsOf, suggestions, prsOnBranch, projectOf };
}

function answerText(round: RoundEvent): string {
	if (round.outcome === "timed_out") return "no answer (timed out; defaults not taken as a decision)";
	if (round.outcome === "skipped") return "skipped";
	const parts = [...round.picked];
	if (round.otherText) parts.push(`"${round.otherText}"`);
	return parts.length > 0 ? parts.join(", ") : "no answer";
}

function optionsLine(round: RoundEvent): string | undefined {
	if (round.options.length === 0) return undefined;
	return round.options
		.map(option => {
			const tags = [];
			if (round.recommended.includes(option.label)) tags.push("recommended");
			if (round.preselected.includes(option.label)) tags.push("default");
			const text = tags.length > 0 ? `${option.label} (${tags.join(", ")})` : option.label;
			return round.picked.includes(option.label) ? `**${text} ✓**` : text;
		})
		.join(" · ");
}

/** `focus` is the PR whose view this is: rounds linked to it are tagged as introduced there, the rest are context. */
function roundBlock(round: RoundEvent, folded: Folded, depth: number, lead: string, focus?: string): string[] {
	const pad = "  ".repeat(depth);
	const prs = (folded.prsOf.get(round.id) ?? []).map(pr => (prKey(pr) === focus ? "**this PR**" : `PR [${prKey(pr)}](${pr.url})`));
	const where = [round.provenance.harness, round.provenance.source, round.provenance.branch && `branch \`${round.provenance.branch}\``, ...prs]
		.filter(Boolean)
		.join(" · ");
	const lines = [`${pad}- ${lead} \`${round.id}\` · ${round.at.slice(0, 16).replace("T", " ")} · ${where}`];
	if (depth > 0 || lead !== "Asked") lines.push(`${pad}  - Q: ${round.question}`);
	if (round.context) {
		lines.push(`${pad}  - Context:`, ...round.context.split("\n").map(line => `${pad}    > ${line}`));
	}
	const options = optionsLine(round);
	if (options) lines.push(`${pad}  - Options: ${options}`);
	if (round.recommendationRationale) lines.push(`${pad}  - Why recommended: ${round.recommendationRationale}`);
	lines.push(`${pad}  - Answer: ${answerText(round)}`);
	if (round.decisionRationale) lines.push(`${pad}  - Why chosen: ${round.decisionRationale}`);
	for (const note of round.notes ?? []) {
		lines.push(`${pad}  - Note on ${note.option}${note.chosen ? "" : " (not chosen)"}: ${note.text}`);
	}
	return lines;
}

/** A replacement chain, each round followed by its follow-ups' chains one level deeper. */
function chainBlock(startId: string, folded: Folded, depth: number, lead: string, focus?: string): string[] {
	const chain = folded.chains.get(startId) ?? [];
	return chain.flatMap((round, index) => [
		...roundBlock(round, folded, depth, index === 0 ? lead : `Replaced \`${chain[index - 1].id}\` with`, focus),
		...(folded.children.get(round.id) ?? []).flatMap(child => chainBlock(child.id, folded, depth + 1, "Follow-up", focus)),
	]);
}

function decisionBlock(decision: Decision, folded: Folded, focus?: string): string[] {
	const root = decision.chain[0];
	const final = decision.chain[decision.chain.length - 1];
	const status = decision.status === "decided" ? `decided: ${answerText(final)}` : "open";
	const lines = [`### ${root.header ? `${root.header}: ` : ""}${root.question}`, "", `\`${decision.id}\` · ${status}`];
	const others = decision.prs.filter(pr => prKey(pr) !== focus);
	if (focus && others.length > 0) lines.push(`Also in: ${others.map(pr => `[${prKey(pr)}](${pr.url})`).join(", ")}`);
	if (decision.issues.length > 0) lines.push(`Issues: ${decision.issues.join(", ")}`);
	lines.push("", ...chainBlock(root.id, folded, 0, "Asked", focus), "");
	return lines;
}

const byTime = (a: Decision, b: Decision) => a.chain[0].at.localeCompare(b.chain[0].at);

/** Decisions grouped once by project and by linked PR, each list in time order. */
interface Groups {
	byProject: Map<string, Decision[]>;
	byPr: Map<string, { pr: PrRef; decisions: Decision[] }>;
}

function group(folded: Folded): Groups {
	const byProject = new Map<string, Decision[]>();
	const byPr = new Map<string, { pr: PrRef; decisions: Decision[] }>();
	for (const decision of [...folded.decisions].sort(byTime)) {
		const list = byProject.get(decision.project) ?? [];
		list.push(decision);
		byProject.set(decision.project, list);
		for (const pr of decision.prs) {
			const entry = byPr.get(prKey(pr)) ?? { pr, decisions: [] };
			entry.decisions.push(decision);
			byPr.set(prKey(pr), entry);
		}
	}
	return { byProject, byPr };
}

export function renderProject(project: string, folded: Folded): string {
	return projectView(project, folded.decisions.filter(decision => decision.project === project).sort(byTime), folded);
}

/** `decisions`: the project's decisions in time order. */
function projectView(project: string, decisions: Decision[], folded: Folded): string {
	const open = decisions.filter(decision => decision.status === "open").length;
	const lines = [
		`# Decisions: ${project}`,
		"",
		`${decisions.length} decisions, ${decisions.length - open} decided, ${open} open. Generated from the decision log; do not edit.`,
		"",
	];
	const unlinked = decisions.filter(decision => decision.prs.length === 0);
	if (unlinked.length > 0) {
		lines.push(`## Not linked to a PR (${unlinked.length})`, "");
		for (const decision of unlinked) lines.push(...decisionBlock(decision, folded));
	}
	// Listed once, under the PR that introduced it; later PRs show on their rounds and in "Also in".
	const byPr = new Map<string, { pr: PrRef; decisions: Decision[] }>();
	for (const decision of decisions) {
		const pr = decision.prs[0];
		if (!pr) continue;
		const entry = byPr.get(prKey(pr)) ?? { pr, decisions: [] };
		entry.decisions.push(decision);
		byPr.set(prKey(pr), entry);
	}
	for (const { pr, decisions: introduced } of byPr.values()) lines.push(...renderPrSection(pr, introduced, folded, "##"));
	return `${lines.join("\n").trimEnd()}\n`;
}

function renderPrSection(pr: PrRef, decisions: Decision[], folded: Folded, level: string): string[] {
	const lines = [`${level} [${prKey(pr)}](${pr.url}) (${decisions.length})`, ""];
	for (const decision of decisions) lines.push(...decisionBlock(decision, folded, prKey(pr)));
	const suggested = folded.suggestions.get(prKey(pr)) ?? [];
	if (suggested.length > 0) {
		lines.push(`${level}# Suggested for this PR, not confirmed`, "", "Made on the same branch before the PR existed. Confirm with `decision_link`.", "");
		for (const round of suggested) lines.push(`- \`${round.id}\` · ${round.question} → ${answerText(round)}`);
		lines.push("");
	}
	return lines;
}

/** Every decision with a round linked to the PR; its other rounds appear as context. */
export function renderPr(pr: PrRef, folded: Folded): string {
	return prView(pr, folded.decisions.filter(decision => decision.prs.some(p => prKey(p) === prKey(pr))).sort(byTime), folded);
}

/** `decisions`: every decision linked to the PR, in time order. */
function prView(pr: PrRef, decisions: Decision[], folded: Folded): string {
	const intro = ["Rounds tagged **this PR** were introduced here; untagged rounds are earlier context.", ""];
	const [heading, blank, ...rest] = renderPrSection(pr, decisions, folded, "#");
	return `${[heading, blank, ...intro, ...rest].join("\n").trimEnd()}\n`;
}

/**
 * One path segment from any project or PR name: unsafe runs become `__`, and
 * leading dots `_`, so `..`, `.` or `` can never name the views folder, its
 * parent, or a hidden file such as `.stamp`.
 */
const slug = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "__").replace(/^\.+/, dots => "_".repeat(dots.length)) || "_";

const viewsDir = () => join(dataDir(), "views");

/** The project's view file: every decision, grouped by the PR that introduced it. */
export function viewPath(project: string, dir = viewsDir()): string {
	return join(dir, `${slug(project)}.md`);
}

/** Bump when the Markdown layout changes, so existing views are rebuilt once. */
const VIEWS_FORMAT = 3;

/** What a batch of new events can change: the rounds they name and the PRs they mention. */
export interface ViewChanges {
	rounds: Set<string>;
	prs: Set<string>;
}

export function changesOf(events: LogEvent[]): ViewChanges {
	const changes: ViewChanges = { rounds: new Set(), prs: new Set() };
	for (const event of events) {
		switch (event.type) {
			case "round":
				changes.rounds.add(event.id);
				break;
			case "relate":
				changes.rounds.add(event.round).add(event.target);
				break;
			case "link":
				for (const id of event.rounds) changes.rounds.add(id);
				if (event.pr) changes.prs.add(prKey(event.pr));
				break;
			case "annotate":
				changes.rounds.add(event.round);
				break;
			case "pr_seen":
				changes.prs.add(prKey(event.pr));
				break;
		}
	}
	return changes;
}

/**
 * An incremental update: the events just appended (as `changes`), the fold
 * without them (a relation can move a round out of a decision, and only the
 * old fold knows where it was), and the log's event count before and after.
 */
export interface ViewUpdate {
	changes: ViewChanges;
	before: Folded;
	from: number;
	to: number;
}

/**
 * Brings the views up to date. With `update`, rewrites only the projects its
 * changes can reach, each with its PR folder, but only when `.stamp` says the
 * views were last rendered from exactly the log `update` starts at; otherwise
 * (no update, an edited `stamp`, a new view format, or a render that failed
 * after its append) it replaces the directory wholesale. `stamp` identifies
 * the inputs besides the log, such as the registry.
 */
export function writeViews(folded: Folded, dir = viewsDir(), stamp = "", update?: ViewUpdate): void {
	const groups = group(folded);
	const stampPath = join(dir, ".stamp");
	const inputs = `${VIEWS_FORMAT}:${stamp}`;
	const current = existsSync(stampPath) ? readFileSync(stampPath, "utf8") : undefined;
	let projects: Iterable<string>;
	if (!update || current !== `${inputs}@${update.from}`) {
		rmSync(dir, { recursive: true, force: true });
		projects = groups.byProject.keys();
	} else {
		const touched = touchedProjects(folded, groups, update.changes);
		for (const project of touchedProjects(update.before, group(update.before), update.changes)) touched.add(project);
		projects = touched;
	}
	mkdirSync(dir, { recursive: true });
	for (const project of projects) writeProject(project, groups, folded, dir);
	writeFileSync(stampPath, `${inputs}@${update?.to ?? "?"}`);
}

/**
 * Projects whose view can differ after `changes`: where each named round now
 * sits and where it would sit alone (a relation can move it between projects),
 * plus every project holding a decision linked to a touched PR, including PRs
 * whose suggestions the round can join or leave.
 */
function touchedProjects(folded: Folded, groups: Groups, changes: ViewChanges): Set<string> {
	const projects = new Set<string>();
	const prs = new Set(changes.prs);
	if (changes.rounds.size > 0) {
		for (const decision of folded.decisions) {
			if (!decision.members.some(round => changes.rounds.has(round.id))) continue;
			projects.add(decision.project);
			for (const pr of decision.prs) prs.add(prKey(pr));
		}
		for (const id of changes.rounds) {
			const round = folded.rounds.get(id);
			if (!round) continue;
			projects.add(folded.projectOf(round));
			for (const pr of folded.prsOf.get(id) ?? []) prs.add(prKey(pr));
			if (round.provenance.branch) {
				for (const key of folded.prsOnBranch.get(`${round.provenance.repo?.toLowerCase()}\0${round.provenance.branch}`) ?? []) prs.add(key);
			}
		}
	}
	for (const key of prs) for (const decision of groups.byPr.get(key)?.decisions ?? []) projects.add(decision.project);
	return projects;
}

/** Rewrites one project's view and its PR folder; removes both when the project has no decisions left. */
function writeProject(project: string, groups: Groups, folded: Folded, dir: string): void {
	const prDir = join(dir, slug(project));
	// Recursive delete: refuse anything but a direct child of the views folder.
	if (dirname(prDir) !== join(dir)) throw new Error(`decision-log: refusing to write outside ${dir}: ${prDir}`);
	rmSync(prDir, { recursive: true, force: true });
	const decisions = groups.byProject.get(project);
	if (!decisions) {
		rmSync(viewPath(project, dir), { force: true });
		return;
	}
	writeFileSync(viewPath(project, dir), projectView(project, decisions, folded));
	const prs = new Map<string, PrRef>();
	for (const decision of decisions) for (const pr of decision.prs) prs.set(prKey(pr), pr);
	if (prs.size === 0) return;
	mkdirSync(prDir, { recursive: true });
	for (const [key, pr] of prs) {
		writeFileSync(join(prDir, `${slug(`${pr.host}-${pr.repo}-${pr.number}`)}.md`), prView(pr, groups.byPr.get(key)!.decisions, folded));
	}
}
