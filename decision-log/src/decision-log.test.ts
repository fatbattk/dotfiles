import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CardAnswer, type CardAnswerParse, createsPr, parseCardAnswer, pendingFromCard, prRefsIn, roundsFromAsk, takeCardAnswers } from "./capture.ts";
import { annotate, onPrCreated, write } from "./ops.ts";
import { loadRegistry, resolveProject, type Registry } from "./registry.ts";
import type { LogEvent, Provenance, RoundEvent } from "./schema.ts";
import { logPath, readLog } from "./store.ts";
import { changesOf, fold, renderPr, renderProject, writeViews } from "./views.ts";

const provenance: Provenance = { harness: "omp", source: "test", session: "s1", repo: "arcade/snake", repoPath: "", branch: "feat" };
const registry: Registry = { projects: {}, monorepos: [], pr_hosts: {}, pr_commands: [] };

const PROBE_FORM =
	'<form><p>ask test</p><fieldset><legend>Choice</legend><label><input type="radio" name="choice" value="delta" checked> Delta</label><label><input type="radio" name="choice" value="epsilon" data-recommended="true"> Epsilon</label><label><input type="radio" name="choice" value="zeta"> Zeta</label></fieldset><label>Secret <input type="password" name="secret" value="hunter2"></label><input type="hidden" name="token" value="tok-123"></form>';

function askResult(text: string, details: Record<string, unknown> = {}) {
	return {
		toolCallId: "call-1",
		input: { html: PROBE_FORM },
		content: [{ type: "text", text }],
		details: { answers: [{ name: "choice", question: "Choice", answer: "Zeta" }], ...details },
		isError: false,
	};
}

describe("omp ask capture", () => {
	test("records the choice with recommendation and default kept apart, and never the secret fields", () => {
		const { rounds } = roundsFromAsk(
			askResult('User answers:\n{\n "choice": "zeta",\n "secret": "typed-secret",\n "token": "tok-123"\n}', {
				notes: [{ name: "choice", option: "Epsilon", unchosen: true, text: "too slow" }],
			}),
			provenance,
		);
		expect(rounds).toHaveLength(1);
		const [round] = rounds;
		expect(round.question).toBe("Choice");
		expect(round.options.map(option => option.label)).toEqual(["Delta", "Epsilon", "Zeta"]);
		expect(round.recommended).toEqual(["Epsilon"]);
		expect(round.preselected).toEqual(["Delta"]);
		expect(round.picked).toEqual(["Zeta"]);
		expect(round.outcome).toBe("submitted");
		expect(round.notes).toEqual([{ option: "Epsilon", chosen: false, text: "too slow" }]);
		const json = JSON.stringify(rounds);
		for (const secret of ["hunter2", "typed-secret", "tok-123"]) expect(json).not.toContain(secret);
	});

	test("a timed-out ask is recorded as timed_out, not as a decision for the default", () => {
		const [round] = roundsFromAsk(askResult('No answer before the timeout; submitted the form\'s current values:\n{"choice":"delta"}', { timedOut: true }), provenance).rounds;
		expect(round.outcome).toBe("timed_out");
		const folded = fold([round], registry);
		expect(folded.decisions[0].status).toBe("open");
	});

	test("an Other answer is free text, not a pick", () => {
		const [round] = roundsFromAsk(askResult('User answers:\n{"choice":"MySQL 8"}'), provenance).rounds;
		expect(round.picked).toEqual([]);
		expect(round.otherText).toBe("MySQL 8");
	});

	test("a form with no choice controls records nothing", () => {
		const result = { ...askResult('User answers:\n{"secret":"x"}'), input: { html: '<form><input type="password" name="secret"></form>' } };
		expect(roundsFromAsk(result, provenance)).toEqual({ rounds: [] });
	});

	test("an unreadable answer records nothing and reports a problem; an empty submission is a valid skip", () => {
		const unreadable = roundsFromAsk(askResult("User answers: (format changed)"), provenance);
		expect(unreadable.rounds).toEqual([]);
		expect(unreadable.problem).toContain("could not read the answer");
		const empty = roundsFromAsk(askResult("User answers:\n{}"), provenance);
		expect(empty.problem).toBeUndefined();
		expect(empty.rounds.map(r => r.outcome)).toEqual(["skipped"]);
	});

	test("data-rationale is read only from recommended options, never from descriptions or unrecommended options", () => {
		const html =
			'<form><p>context: we prefer cheap options</p><fieldset><legend>Store</legend>' +
			'<label><input type="radio" name="store" value="sqlite" data-recommended="true" data-rationale="one file, no new service"> SQLite</label>' +
			'<label><input type="radio" name="store" value="redis" data-rationale="should be ignored"> Redis</label></fieldset>' +
			'<select name="db"><option value="pg" data-recommended="true">Postgres</option><option value="my">MySQL</option></select></form>';
		const { rounds } = roundsFromAsk({ ...askResult('User answers:\n{"store":"redis","db":"pg"}'), input: { html } }, provenance);
		const byName = Object.fromEntries(rounds.map(r => [r.question, r]));
		expect(byName.store.recommendationRationale).toBe("one file, no new service");
		expect(byName.store.decisionRationale).toBeUndefined();
		expect(byName.db.recommendationRationale).toBeUndefined();
		expect(JSON.stringify(rounds)).not.toContain("should be ignored");
	});

	test("each choice keeps the prose shown before it as context; pre blocks keep their lines; typed and hidden values never appear", () => {
		// A lead-in paragraph and a pre block before a radio fieldset, then a second question with its own lead-in.
		const html =
			"<form>\n<p><b>3 of 4.</b> On the leaderboard:</p>\n" +
			"<pre>nit: sort by `rank`\nbefore `name` so ties\nstay stable?</pre>\n" +
			'<fieldset><legend>Which order?</legend>\n<label><input type="radio" name="q3" value="rank"> Rank</label>\n' +
			'<label><input type="radio" name="q3" value="name"> Name</label>\n<label><input type="radio" name="q3" value="either"> Either</label>\n</fieldset>\n' +
			'<p>Second   one.</p><textarea name="why">typed-secret</textarea><input type="hidden" name="t" value="tok-9">' +
			'<select name="next"><option value="a">Stop</option><option value="b">Go on</option></select>\n<p>trailing text</p></form>';
		const { rounds } = roundsFromAsk(
			{ ...askResult('User answers:\n{"q3":"rank","next":"b"}', { answers: [{ name: "q3", question: "Which order?", answer: "Rank" }] }), input: { html } },
			provenance,
		);
		expect(rounds.map(r => [r.question, r.context])).toEqual([
			["Which order?", "3 of 4. On the leaderboard:\nnit: sort by `rank`\nbefore `name` so ties\nstay stable?"],
			["next", "Second one."],
		]);
		const json = JSON.stringify(rounds);
		for (const leaked of ["typed-secret", "tok-9", "Rank Name", "trailing text"]) expect(json).not.toContain(leaked);
	});
});

describe("bb card capture", () => {
	const input = {
		questions: [
			{
				question: "DLPROBE card: pick Gamma please",
				header: "Probe 2",
				context: "ctx",
				options: [{ label: "Alpha", description: "a" }, { label: "Beta", description: "b", recommended: true }, { label: "Gamma", description: "c" }],
			},
		],
	};
	const message = `Your earlier AskUserQuestion tool call has finished. Its result:\n\n${JSON.stringify({
		questions: [{ question: "DLPROBE card: pick Gamma please", options: [{ label: "Alpha" }, { label: "Beta" }, { label: "Gamma" }], multiSelect: false }],
		answers: { "DLPROBE card: pick Gamma please": "OMEGA" },
		annotations: { "DLPROBE card: pick Gamma please": { optionNotes: { Beta: "breaks offline" } } },
	})}`;

	const answerMessage = (answers: Record<string, string>, labels = ["Alpha", "Beta", "Gamma"]) => {
		const parsed = parseCardAnswer(
			`Your earlier AskUserQuestion tool call has finished. Its result:\n\n${JSON.stringify({
				questions: [{ question: "DLPROBE card: pick Gamma please", options: labels.map(label => ({ label })), multiSelect: false }],
				answers,
			})}`,
		) as { answer: CardAnswer };
		return parsed.answer;
	};
	const none: ReadonlySet<string> = new Set();

	test("joins the tool_call question with the later answer message", () => {
		const parsed = parseCardAnswer(message) as { answer: CardAnswer };
		expect(parsed.answer).toBeDefined();
		const { rounds, remaining } = takeCardAnswers(pendingFromCard("call-9", input), parsed.answer, "1700000000000", provenance, none);
		expect(remaining).toEqual([]);
		const [round] = rounds;
		expect(round.recommended).toEqual(["Beta"]);
		expect(round.preselected).toEqual(["Beta"]);
		expect(round.recommendationRationale).toBeUndefined();
		expect(round.options.map(option => option.description)).toEqual(["a", "b", "c"]);
		expect(round.picked).toEqual([]);
		expect(round.otherText).toBe("OMEGA");
		expect(round.header).toBe("Probe 2");
		expect(round.notes).toEqual([{ option: "Beta", chosen: false, text: "breaks offline" }]);
	});

	test("two cards with the same wording are told apart by their options", () => {
		const other = { questions: [{ ...input.questions[0], options: [{ label: "Yes", recommended: true }, { label: "No" }] }] };
		const queue = [...pendingFromCard("call-other", other), ...pendingFromCard("call-9", input)];
		const { rounds, remaining } = takeCardAnswers(queue, answerMessage({ "DLPROBE card: pick Gamma please": "Gamma" }), "1", provenance, none);
		expect(rounds.map(round => [round.picked, round.recommended])).toEqual([[["Gamma"], ["Beta"]]]);
		expect(remaining.map(item => item.toolCallId)).toEqual(["call-other"]);
	});

	test("identical pending cards are ambiguous: nothing is recorded or consumed", () => {
		const queue = [...pendingFromCard("call-a", input), ...pendingFromCard("call-b", input)];
		const { rounds, remaining } = takeCardAnswers(queue, answerMessage({ "DLPROBE card: pick Gamma please": "Gamma" }), "1", provenance, none);
		expect(rounds).toEqual([]);
		expect(remaining).toHaveLength(2);
	});

	test("a replay never consumes a newer identical card: old answer, new card, replay, new answer", () => {
		const oldAnswer = answerMessage({ "DLPROBE card: pick Gamma please": "Gamma" });
		const first = takeCardAnswers(pendingFromCard("call-old", input), oldAnswer, "100", provenance, none);
		expect(first.rounds).toHaveLength(1);
		const recorded = new Set([first.rounds[0].id]);
		const queue = [...first.remaining, ...pendingFromCard("call-new", input)];
		const replay = takeCardAnswers(queue, oldAnswer, "100", provenance, recorded);
		expect(replay.rounds).toEqual([]);
		expect(replay.lost).toEqual([]);
		expect(replay.remaining.map(item => item.toolCallId)).toEqual(["call-new"]);
		const newAnswer = answerMessage({ "DLPROBE card: pick Gamma please": "Alpha" });
		const second = takeCardAnswers(replay.remaining, newAnswer, "200", provenance, recorded);
		expect(second.rounds.map(round => round.picked)).toEqual([["Alpha"]]);
		expect(second.rounds[0].id).not.toBe(first.rounds[0].id);
		expect(second.remaining).toEqual([]);
	});

	test("an answer with no pending card (prefix-shaped text, or asked before a restart) records nothing and is reported lost", () => {
		const result = takeCardAnswers([], answerMessage({ "DLPROBE card: pick Gamma please": "Gamma" }), "1", provenance, none);
		expect(result.rounds).toEqual([]);
		expect(result.lost).toEqual(["DLPROBE card: pick Gamma please"]);
	});

	test("only a 'Why recommended:' line in context is the card's recommendation reason", () => {
		const card = (context: string, recommended = true) => ({
			questions: [{ ...input.questions[0], context, options: [{ label: "Alpha" }, { label: "Beta", recommended }, { label: "Gamma" }] }],
		});
		const answer = answerMessage({ "DLPROBE card: pick Gamma please": "Gamma" });
		const take = (context: string, recommended = true) =>
			takeCardAnswers(pendingFromCard("call-r", card(context, recommended)), answer, "1", provenance, none).rounds[0];
		const withReason = take("We found X.\nWhy recommended: works offline");
		expect(withReason.recommendationRationale).toBe("works offline");
		expect(withReason.decisionRationale).toBeUndefined();
		expect(take("We found X; Beta works offline.").recommendationRationale).toBeUndefined();
		expect(take("Why recommended: no option is marked", false).recommendationRationale).toBeUndefined();
		expect(take("Why recommended:\nOrdinary background").recommendationRationale).toBeUndefined();
		expect(take("Why recommended:   \nOrdinary background").recommendationRationale).toBeUndefined();
	});

	test("the same answer message always maps to the same round id", () => {
		const answer = answerMessage({ "DLPROBE card: pick Gamma please": "Gamma" });
		const a = takeCardAnswers(pendingFromCard("call-9", input), answer, "1700000000000", provenance, none).rounds[0];
		const b = takeCardAnswers(pendingFromCard("call-x", input), answer, "1700000000000", provenance, none).rounds[0];
		expect(a.id).toBe(b.id);
	});

	test("ordinary user messages are not answers", () => {
		expect(parseCardAnswer("please use Gamma")).toBeUndefined();
		const prefix = "Your earlier AskUserQuestion tool call has finished. ";
		const broken: CardAnswerParse[] = [
			parseCardAnswer(`${prefix}(no payload)`),
			parseCardAnswer(`${prefix}${JSON.stringify({ answers: { "Q?": "A" } })}`),
			parseCardAnswer(`${prefix}${JSON.stringify({ questions: [null], answers: { "Q?": "A" } })}`),
			parseCardAnswer(`${prefix}${JSON.stringify({ questions: [{ question: "Other?" }], answers: { "Q?": "A" } })}`),
		];
		for (const result of broken) expect(result && "problem" in result).toBe(true);
		const skippedOnly = parseCardAnswer(`${prefix}${JSON.stringify({ questions: [{ question: "Q?", options: [{ label: "A" }] }], answers: {}, skipped: ["Q?"] })}`);
		expect(skippedOnly && "answer" in skippedOnly).toBe(true);
	});
});

function round(id: string, at: string, extra: Partial<RoundEvent> = {}): RoundEvent {
	return {
		v: 1,
		type: "round",
		id,
		at,
		kind: "choice",
		question: `Q ${id}`,
		header: "Approach",
		options: [{ label: "A" }, { label: "B" }],
		recommended: ["B"],
		preselected: [],
		picked: ["A"],
		outcome: "submitted",
		provenance,
		...extra,
	};
}

describe("decision tree", () => {
	const log: LogEvent[] = [
		round("r1", "2026-12-01T00:00:00Z"),
		round("r2", "2026-12-01T00:01:00Z"),
		round("r3", "2026-12-01T00:02:00Z", { picked: [], otherText: "yes" }),
		round("r4", "2026-12-01T00:03:00Z", { picked: ["B"] }),
		{ v: 1, type: "relate", id: "e1", at: "2026-12-01T00:02:30Z", round: "r3", relation: "parent", target: "r1", by: "t" },
		{ v: 1, type: "relate", id: "e2", at: "2026-12-01T00:03:30Z", round: "r4", relation: "supersedes", target: "r1", by: "t" },
	];

	test("rounds sharing a header stay separate decisions without an explicit edge", () => {
		const folded = fold(log, registry);
		expect(folded.decisions.map(decision => decision.id).sort()).toEqual(["r1", "r2"]);
	});

	test("supersedes extends the chain and the latest round settles it; parent hangs a follow-up", () => {
		const folded = fold(log, registry);
		const decision = folded.decisions.find(d => d.id === "r1");
		expect(decision?.chain.map(r => r.id)).toEqual(["r1", "r4"]);
		expect(decision?.status).toBe("decided");
		expect(folded.children.get("r1")?.map(r => r.id)).toEqual(["r3"]);
		const view = renderProject("arcade/snake", folded);
		expect(view).toContain("decided: B");
		expect(view).toContain("Follow-up `r3`");
	});

	test("a confirmed PR groups its decisions; same-branch rounds from elsewhere are only suggested", () => {
		const text = "Created https://git.example.com/arcade/mono/pull/42 ok";
		// Only github.com is built in; other hosts come from the registry's pr_hosts.
		expect(prRefsIn(text)).toEqual([]);
		// Likewise only `gh pr create` counts as creating a PR; other CLIs come from pr_commands.
		expect(createsPr("cd app && gh  pr create --draft")).toBe(true);
		expect(createsPr("git submit -m x")).toBe(false);
		expect(createsPr("git submit -m x", ["git submit"])).toBe(true);
		expect(createsPr("echo git submitted", ["git submit"])).toBe(false);
		const pr = prRefsIn(text, { "git.example.com": "example" })[0];
		expect(pr).toEqual({ host: "example", repo: "arcade/mono", number: 42, url: "https://git.example.com/arcade/mono/pull/42" });
		const folded = fold(
			[
				...log,
				{ v: 1, type: "link", id: "e3", at: "2026-12-02T00:00:00Z", rounds: ["r2"], pr, by: "pr-watcher" },
				{ v: 1, type: "pr_seen", id: "e4", at: "2026-12-02T00:00:00Z", pr, repo: "arcade/snake", branch: "feat", session: "s1" },
			],
			registry,
		);
		expect(folded.decisions.find(d => d.id === "r2")?.prs).toEqual([pr]);
		expect(folded.suggestions.get("example/arcade/mono#42")?.map(r => r.id).sort()).toEqual(["r1", "r3", "r4"]);
	});

	test("a follow-up's replacement renders in both views, and each PR claims only the rounds linked to it", () => {
		const [pr1, pr2] = prRefsIn("https://github.com/arcade/snake/pull/1 https://github.com/arcade/snake/pull/2");
		const folded = fold(
			[
				round("a", "2026-12-01T00:00:00Z"),
				round("b", "2026-12-01T00:01:00Z"),
				round("c", "2026-12-01T00:02:00Z", { picked: ["B"] }),
				{ v: 1, type: "relate", id: "e1", at: "2026-12-01T00:01:30Z", round: "b", relation: "parent", target: "a", by: "t" },
				{ v: 1, type: "relate", id: "e2", at: "2026-12-01T00:02:30Z", round: "c", relation: "supersedes", target: "b", by: "t" },
				{ v: 1, type: "link", id: "e3", at: "2026-12-02T00:00:00Z", rounds: ["a"], pr: pr1, by: "t" },
				{ v: 1, type: "link", id: "e4", at: "2026-12-03T00:00:00Z", rounds: ["c"], pr: pr2, by: "t" },
			],
			registry,
		);
		expect(folded.decisions.map(decision => decision.id)).toEqual(["a"]);
		expect(folded.decisions[0].members.map(r => r.id).sort()).toEqual(["a", "b", "c"]);
		expect(folded.decisions[0].prs).toEqual([pr1, pr2]);
		expect(renderProject("arcade/snake", folded)).toContain("  - Replaced `b` with `c`");
		const prView = renderPr(pr2, folded).split("\n");
		expect(prView.find(line => line.includes("Replaced `b` with `c`"))).toContain("**this PR**");
		expect(prView.find(line => line.includes("Asked `a`"))).not.toContain("**this PR**");
		const dir = mkdtempSync(join(tmpdir(), "decision-log-views-"));
		writeViews(folded, dir);
		expect(existsSync(join(dir, "arcade__snake", "github-arcade__snake-2.md"))).toBe(true);
		rmSync(dir, { recursive: true, force: true });
	});

	test("rounds caught in a relation cycle render once, and rendering terminates", () => {
		const folded = fold(
			[
				round("x", "2026-12-01T00:00:00Z"),
				round("y", "2026-12-01T00:01:00Z"),
				{ v: 1, type: "relate", id: "e1", at: "2026-12-01T00:02:00Z", round: "x", relation: "parent", target: "y", by: "t" },
				{ v: 1, type: "relate", id: "e2", at: "2026-12-01T00:03:00Z", round: "y", relation: "parent", target: "x", by: "t" },
			],
			registry,
		);
		expect(folded.decisions.flatMap(decision => decision.members.map(r => r.id)).sort()).toEqual(["x", "y"]);
		const view = renderProject("arcade/snake", folded);
		expect(view.match(/(Asked|Follow-up) `x`/g)).toHaveLength(1);
		expect(view.match(/(Asked|Follow-up) `y`/g)).toHaveLength(1);
	});

	test("rewriting only what each batch touches always matches a full rebuild", () => {
		const other: Provenance = { ...provenance, repo: "arcade/pong", branch: "pong-feat" };
		const third: Provenance = { ...provenance, repo: "arcade/tetris", branch: "tetris-feat" };
		const [pr1, pr2, pr3] = prRefsIn("https://github.com/arcade/snake/pull/1 https://github.com/arcade/pong/pull/2 https://github.com/arcade/pong/pull/3");
		const batches: LogEvent[][] = [
			[round("p1", "2026-12-01T00:00:00Z"), round("q1", "2026-12-01T00:01:00Z", { provenance: other }), round("w1", "2026-12-01T00:02:00Z", { provenance: other })],
			[{ v: 1, type: "pr_seen", id: "s1", at: "2026-12-01T00:05:00Z", pr: pr2, repo: "arcade/pong", branch: "pong-feat", session: "s1" }],
			[{ v: 1, type: "link", id: "l1", at: "2026-12-01T00:06:00Z", rounds: ["p1"], pr: pr1, by: "t" }],
			// q1 (arcade/pong, suggested for pr2) becomes a follow-up of p1 and leaves the arcade/pong view.
			[{ v: 1, type: "relate", id: "r1", at: "2026-12-01T00:07:00Z", round: "q1", relation: "parent", target: "p1", by: "t" }],
			// Linking q1 to pr2 drops it from pr2's suggestions; pr2's file now lives under arcade/snake.
			[{ v: 1, type: "link", id: "l2", at: "2026-12-01T00:08:00Z", rounds: ["q1"], pr: pr2, by: "t" }],
			[{ v: 1, type: "annotate", id: "n1", at: "2026-12-01T00:09:00Z", round: "q1", decisionRationale: "ships first", by: "t" }],
			[round("q2", "2026-12-01T00:10:00Z", { provenance: other })],
			// w1 leaves pr2's suggestions by being linked to pr3; pr2's views sit under arcade/snake, which nothing else here touches.
			[{ v: 1, type: "link", id: "l3", at: "2026-12-01T00:11:00Z", rounds: ["w1"], pr: pr3, by: "t" }],
			// Reparenting: m1 (arcade/pong, on a branch with no PR) follows up p1 (arcade/snake), then moves
			// under c1 (arcade/tetris). Nothing in the new fold points back at arcade/snake, yet its view must drop m1.
			[round("c1", "2026-12-01T00:12:00Z", { provenance: third }), round("m1", "2026-12-01T00:12:30Z", { provenance: { ...other, branch: "solo" } })],
			[{ v: 1, type: "relate", id: "r2", at: "2026-12-01T00:13:00Z", round: "m1", relation: "parent", target: "p1", by: "t" }],
			[{ v: 1, type: "relate", id: "r3", at: "2026-12-01T00:14:00Z", round: "m1", relation: "parent", target: "c1", by: "t" }],
		];
		const snapshot = (dir: string): Record<string, string> => {
			const files: Record<string, string> = {};
			for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
				if (entry.isFile() && entry.name !== ".stamp") files[join(entry.parentPath, entry.name).slice(dir.length)] = readFileSync(join(entry.parentPath, entry.name), "utf8");
			}
			return files;
		};
		const incremental = mkdtempSync(join(tmpdir(), "decision-log-inc-"));
		const full = mkdtempSync(join(tmpdir(), "decision-log-full-"));
		const log: LogEvent[] = [];
		for (const batch of batches) {
			const before = fold(log, registry);
			log.push(...batch);
			writeViews(fold(log, registry), incremental, "s", { changes: changesOf(batch), before, from: log.length - batch.length, to: log.length });
			writeViews(fold(log, registry), full);
			expect(snapshot(incremental)).toEqual(snapshot(full));
		}
		expect(readFileSync(join(incremental, "arcade__snake.md"), "utf8")).not.toContain("`m1`");
		expect(readFileSync(join(incremental, "arcade__tetris.md"), "utf8")).toContain("`m1`");
		expect(existsSync(join(incremental, "arcade__pong.md"))).toBe(true);
		expect(readFileSync(join(incremental, "arcade__snake", "github-arcade__pong-2.md"), "utf8")).toContain("ships first");

		const settled = (stamp: string): void =>
			writeViews(fold(log, registry), incremental, stamp, { changes: changesOf([]), before: fold(log, registry), from: log.length, to: log.length });

		// A changed stamp (the registry was edited) rebuilds everything, so stale files go.
		writeFileSync(join(incremental, "stale.md"), "x");
		settled("s");
		expect(existsSync(join(incremental, "stale.md"))).toBe(true);
		settled("edited");
		expect(existsSync(join(incremental, "stale.md"))).toBe(false);

		// A render that failed after its append: the log moved on, the views did not. The retry
		// appends nothing (its events dedupe) yet must still repair the views.
		writeFileSync(join(incremental, "stale.md"), "x");
		log.push(round("late", "2026-12-01T00:20:00Z", { provenance: third }));
		settled("edited");
		writeViews(fold(log, registry), full);
		expect(existsSync(join(incremental, "stale.md"))).toBe(false);
		expect(snapshot(incremental)).toEqual(snapshot(full));
		expect(readFileSync(join(incremental, "arcade__tetris.md"), "utf8")).toContain("`late`");
		rmSync(incremental, { recursive: true, force: true });
		rmSync(full, { recursive: true, force: true });
	});

	test("project names like '..', '.', '' or '.stamp' stay inside the views folder and never touch the log", () => {
		const parent = mkdtempSync(join(tmpdir(), "decision-log-escape-"));
		const sentinel = join(parent, "decisions.jsonl");
		writeFileSync(sentinel, "keep me\n");
		const views = join(parent, "views");
		const [pr] = prRefsIn("https://github.com/arcade/snake/pull/9");
		const log: LogEvent[] = ["..", ".", "", ".stamp", "../.."].map((project, index) =>
			round(`e${index}`, `2026-12-01T00:0${index}:00Z`, { project }),
		);
		log.push({ v: 1, type: "link", id: "l1", at: "2026-12-01T00:09:00Z", rounds: ["e0", "e2"], pr, by: "t" });
		// The first write rebuilds (no stamp yet); the second takes the incremental path.
		writeViews(fold(log, registry), views, "", { changes: changesOf(log), before: fold([], registry), from: 0, to: log.length });
		writeViews(fold(log, registry), views, "", { changes: changesOf(log), before: fold([], registry), from: log.length, to: log.length });
		expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
		expect(readdirSync(parent).sort()).toEqual(["decisions.jsonl", "views"]);
		// ".." → "__", "." and "" → "_", ".stamp" → "_stamp", "../.." → "____.."; PR folders for ".." and "".
		expect(readdirSync(views).sort()).toEqual([".stamp", "_", "_.md", "__", "__.md", "____...md", "_stamp.md"]);
		rmSync(parent, { recursive: true, force: true });
	});

	test("rationale annotations override field by field, and a recommendation's reason never shows as why it was chosen", () => {
		const folded = fold(
			[
				round("g", "2026-12-01T00:00:00Z", { options: [{ label: "Green" }, { label: "Blue" }], recommended: ["Green"], picked: ["Blue"] }),
				{ v: 1, type: "annotate", id: "n1", at: "2026-12-01T00:01:00Z", round: "g", recommendationRationale: "old reason", by: "t" },
				{ v: 1, type: "annotate", id: "n2", at: "2026-12-01T00:02:00Z", round: "g", recommendationRationale: "Green matches the brand", by: "t" },
			],
			registry,
		);
		expect(folded.rounds.get("g")?.recommendationRationale).toBe("Green matches the brand");
		expect(folded.rounds.get("g")?.decisionRationale).toBeUndefined();
		const view = renderProject("arcade/snake", folded);
		expect(view).toContain("Why recommended: Green matches the brand");
		expect(view).not.toContain("Why chosen");
		const withReason = fold(
			[...folded.rounds.values(), { v: 1, type: "annotate", id: "n3", at: "2026-12-01T00:03:00Z", round: "g", decisionRationale: "Blue tested better", by: "t" }],
			registry,
		);
		expect(withReason.rounds.get("g")).toMatchObject({ recommendationRationale: "Green matches the brand", decisionRationale: "Blue tested better" });
	});
});

describe("registry", () => {
	const reg: Registry = {
		projects: {
			dungeon: [{ repo: "arcade/mono", path: "games/dungeon" }, { bb_project: "proj_dungeon" }],
			dungeonEngine: [{ repo: "arcade/mono", path: "games/dungeon/engine" }],
		},
		monorepos: ["arcade/mono"],
		pr_hosts: {},
		pr_commands: [],
	};

	test("deepest repo path wins, then bb project, and monorepo roots wait in the inbox", () => {
		expect(resolveProject({ harness: "omp", source: "t", repo: "arcade/mono", repoPath: "games/dungeon/engine/src" }, reg)).toBe("dungeonEngine");
		expect(resolveProject({ harness: "omp", source: "t", repo: "arcade/mono", repoPath: "games/dungeon-other" }, reg)).toBeUndefined();
		expect(resolveProject({ harness: "omp", source: "t", repo: "arcade/mono", repoPath: "", bbProject: "proj_dungeon" }, reg)).toBe("dungeon");
		expect(resolveProject({ harness: "omp", source: "t", repo: "arcade/snake", repoPath: "" }, reg)).toBe("arcade/snake");
	});

	test("pr_hosts aliases are unique and never github's, so two hosts' PRs can't share a key", () => {
		const dir = mkdtempSync(join(tmpdir(), "decision-log-reg-"));
		const load = (hosts: string) => {
			writeFileSync(join(dir, "projects.yml"), `pr_hosts:\n${hosts}`);
			return () => loadRegistry(join(dir, "projects.yml"));
		};
		expect(load("  a.example.com: a\n  b.example.com: b\n")().pr_hosts).toEqual({ "a.example.com": "a", "b.example.com": "b" });
		expect(load("  a.example.com: same\n  b.example.com: same\n")).toThrow("unique alias");
		expect(load("  a.example.com: github\n")).toThrow("unique alias");
		expect(load("  github.com: gh\n")).toThrow("unique alias");
		writeFileSync(join(dir, "projects.yml"), "pr_commands:\n  - git submit\n  - ''\n");
		expect(() => loadRegistry(join(dir, "projects.yml"))).toThrow("pr_commands");
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("git provenance", () => {
	const probe = `import { gitProvenance } from "./ops.ts"; console.log(JSON.stringify(gitProvenance(${JSON.stringify(import.meta.dir)})));`;
	const run = (env: Record<string, string>) =>
		JSON.parse(Bun.spawnSync([process.execPath, "-e", probe], { cwd: import.meta.dir, env, stdout: "pipe" }).stdout.toString());

	test("a checkout gives repo facts, and git missing from PATH gives empty provenance instead of throwing", () => {
		expect(run({ PATH: process.env.PATH ?? "" }).repoPath).toBe("decision-log/src");
		expect(run({ PATH: "" })).toEqual({});
	});
});

describe("store and ops", () => {
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "decision-log-"));
		process.env.XDG_DATA_HOME = join(dir, "data");
		process.env.XDG_STATE_HOME = join(dir, "state");
		process.env.DECISION_LOG_REGISTRY = join(dir, "none.yml");
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("duplicate ids are written once, and a PR created in the session links only that session's rounds", () => {
		const mine = round("m1", "2026-12-01T00:00:00Z");
		const other = round("o1", "2026-12-01T00:00:00Z", { provenance: { ...provenance, session: "s2" } });
		expect(write([mine, other, mine])).toHaveLength(2);
		expect(write([mine])).toHaveLength(0);
		const pr = prRefsIn("https://github.com/arcade/snake/pull/7")[0];
		expect(onPrCreated(pr, "s1", "arcade/snake", "feat")).toBe(1);
		const links = readLog().filter(event => event.type === "link");
		expect(links).toHaveLength(1);
		expect(links[0].type === "link" && links[0].rounds).toEqual(["m1"]);
		const view = readFileSync(join(process.env.XDG_DATA_HOME ?? "", "decision-log", "views", "arcade__snake.md"), "utf8");
		expect(view).toContain("[github/arcade/snake#7]");
		expect(view).toContain("Suggested for this PR");
		expect(logPath()).toStartWith(dir);
	});

	test("annotate rejects unknown rounds and empty annotations, and its rationale reaches the written view", () => {
		write([round("a1", "2026-12-01T00:00:00Z")]);
		expect(() => annotate({ round: "nope", recommendation_rationale: "x" }, "t")).toThrow("Unknown round");
		expect(() => annotate({ round: "a1" }, "t")).toThrow("Pass recommendation_rationale or decision_rationale");
		annotate({ round: "a1", decision_rationale: "user: cheaper to run" }, "t");
		const view = readFileSync(join(process.env.XDG_DATA_HOME ?? "", "decision-log", "views", "arcade__snake.md"), "utf8");
		expect(view).toContain("Why chosen: user: cheaper to run");
	});
});
