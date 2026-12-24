// decision-log capture for omp. Records every answered question as a round in
// the shared decision log (decision-log/ at this repo's root):
// - omp `ask`: from its tool_result (choice controls only; secrets never read).
// - bb question cards: the question on tool_call, the answer from the later
//   user message bb delivers, matched by question text.
// - PRs created in this session (gh pr create, or the registry's pr_commands)
//   link this session's unlinked rounds.
// Also gives the agent decision_record/relate/link/list tools for decisions
// settled in chat and for explicit supersedes/follow-up edges.
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	cardRoundId,
	type PendingCardQuestion,
	createsPr,
	parseCardAnswer,
	pendingFromCard,
	prRefsIn,
	takeCardAnswers,
	roundsFromAsk,
} from "../../../decision-log/src/capture.ts";
import { annotate, gitProvenance, link, list, missingRounds, onPrCreated, recordDecision, relate, write } from "../../../decision-log/src/ops.ts";
import { loadRegistry, resolveProject } from "../../../decision-log/src/registry.ts";
import type { Provenance } from "../../../decision-log/src/schema.ts";
import { INBOX, viewPath } from "../../../decision-log/src/views.ts";

/** bb's AskUserQuestion, whatever MCP server prefix mounts it. Swapping UIs means adding its tool here. */
const DEFERRED_CARD_TOOL = /askuserquestion$/i;

function provenance(ctx: ExtensionContext, source: string): Provenance {
	const env = process.env;
	return {
		harness: "omp",
		source,
		ui: env.BB_THREAD_ID ? "bb" : ctx.hasUI ? "tui" : undefined,
		session: ctx.sessionManager.getSessionId(),
		...(env.BB_THREAD_ID ? { thread: env.BB_THREAD_ID } : {}),
		...(env.BB_PROJECT_ID ? { bbProject: env.BB_PROJECT_ID } : {}),
		cwd: ctx.cwd,
		...gitProvenance(ctx.cwd),
	};
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("\n");
}

function warn(ctx: ExtensionContext, error: unknown): void {
	ctx.ui.notify(`decision-log: ${error instanceof Error ? error.message : String(error)}`, "warning");
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

export default function decisionLog(pi: ExtensionAPI): void {
	const z = pi.zod;
	/** Card questions awaiting their answer message, per session, oldest first. */
	const pending = new Map<string, PendingCardQuestion[]>();

	pi.on("session_shutdown", (_event, ctx) => {
		const session = ctx.sessionManager.getSessionId();
		const waiting = pending.get(session)?.length ?? 0;
		pending.delete(session);
		// Not a confirmed loss: the cards may just be unanswered. If they were answered, bb's answer format may have changed.
		if (waiting > 0) {
			ctx.ui.notify(
				`decision-log: ${waiting} bb card question(s) asked this session had no answer observed (unanswered, or bb's answer format changed); not recorded.`,
				"info",
			);
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (!DEFERRED_CARD_TOOL.test(event.toolName)) return;
		const session = ctx.sessionManager.getSessionId();
		pending.set(session, [...(pending.get(session) ?? []), ...pendingFromCard(event.toolCallId, event.input)]);
	});

	pi.on("tool_result", (event, ctx) => {
		try {
			if (event.toolName === "ask") {
				const { rounds, problem } = roundsFromAsk(event, provenance(ctx, "omp-ask"));
				if (problem) {
					warn(ctx, problem);
					return { additionalContext: `Decision log ${problem}. Record this answer with decision_record.` };
				}
				const written = write(rounds) as typeof rounds;
				if (written.length === 0) return;
				const unexplained = written.filter(round => round.recommended.length > 0 && !round.recommendationRationale).map(round => round.id);
				return {
					additionalContext: [
						`Decision log recorded ${written.map(round => round.id).join(", ")}. If this replaces or follows up an earlier round, call decision_relate with that round's id.`,
						...(unexplained.length > 0
							? [`${unexplained.join(", ")} recommended an option without data-rationale; add your reason with decision_annotate recommendation_rationale.`]
							: []),
					].join(" "),
				};
			}
			const command = event.input.command;
			if (event.toolName !== "bash" || event.isError || typeof command !== "string") return;
			const registry = loadRegistry();
			if (!createsPr(command, registry.pr_commands)) return;
			const prs = prRefsIn(textOf(event.content), registry.pr_hosts);
			// A stack submit prints several PRs; which rounds belong to which is unknown, so link none.
			if (prs.length !== 1) return;
			const facts = gitProvenance(ctx.cwd);
			onPrCreated(prs[0], ctx.sessionManager.getSessionId(), facts.repo, facts.branch);
		} catch (error) {
			warn(ctx, error);
		}
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "user") return;
		try {
			const parsed = parseCardAnswer(textOf(message.content));
			if (!parsed) return;
			if ("problem" in parsed) {
				warn(ctx, parsed.problem);
				return;
			}
			const session = ctx.sessionManager.getSessionId();
			const answerKey = String(message.timestamp ?? "");
			const where = provenance(ctx, "bb-card");
			const ids = parsed.answer.questions.map(question => cardRoundId(where, answerKey, question.question));
			const missing = new Set(missingRounds(ids));
			const recorded = new Set(ids.filter(id => !missing.has(id)));
			const { rounds, remaining, lost } = takeCardAnswers(pending.get(session) ?? [], parsed.answer, answerKey, where, recorded);
			if (rounds.length > 0) {
				write(rounds);
				pending.set(session, remaining);
			}
			for (const question of lost) {
				warn(ctx, `answer to "${question}" not recorded: no single matching card in this session (asked before an omp restart?). Record it with decision_record.`);
			}
		} catch (error) {
			warn(ctx, error);
		}
	});

	pi.registerTool({
		name: "decision_record",
		label: "Decision Record",
		description:
			"Record a decision settled in chat rather than through a question tool (answered asks and bb cards are recorded automatically). Include every option offered, the one(s) you explicitly recommended, and what the user chose. Pass supersedes or parent with an earlier round id to place it in that decision's tree. When you recommend an option in an ask form or bb card, state your reason so it is recorded with the answer: data-rationale=\"…\" next to data-recommended on the ask input/option/card, or a line `Why recommended: …` in the bb card question's context.",
		parameters: z.object({
			question: z.string(),
			options: z.array(z.string()).optional(),
			recommended: z.array(z.string()).optional(),
			picked: z.array(z.string()).optional(),
			other_text: z.string().optional().describe("Free-text answer that matched no option"),
			note: z.string().optional().describe("The user's reason or note"),
			recommendation_rationale: z.string().optional().describe("Why you recommended what you did"),
			decision_rationale: z.string().optional().describe("Why the choice was adopted, only as the user stated it; never your recommendation's reason"),
			header: z.string().optional(),
			project: z.string().optional().describe("Project key; omit to resolve it from the working directory"),
			supersedes: z.string().optional().describe("Round id this replaces"),
			parent: z.string().optional().describe("Round id this is a follow-up to"),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { round } = recordDecision(params, provenance(ctx, "prose"));
			return text(`Recorded round ${round.id}.`);
		},
	});

	pi.registerTool({
		name: "decision_relate",
		label: "Decision Relate",
		description: "Add an explicit edge between two recorded rounds: supersedes (round replaces target) or parent (round is a follow-up to target).",
		parameters: z.object({ round: z.string(), relation: z.enum(["supersedes", "parent"]), target: z.string() }),
		async execute(_id, params) {
			relate(params.round, params.relation, params.target, "omp");
			return text(`Related ${params.round} ${params.relation} ${params.target}.`);
		},
	});

	pi.registerTool({
		name: "decision_annotate",
		label: "Decision Annotate",
		description:
			"Add rationale to a recorded round. recommendation_rationale: why you recommended what you did. decision_rationale: why the picked option was adopted, only when the user stated it; never copy your recommendation's reason, since the user may have picked something else.",
		parameters: z.object({ round: z.string(), recommendation_rationale: z.string().optional(), decision_rationale: z.string().optional() }),
		async execute(_id, params) {
			annotate(params, "omp");
			return text(`Annotated ${params.round}.`);
		},
	});

	pi.registerTool({
		name: "decision_link",
		label: "Decision Link",
		description: "Attach rounds to a confirmed PR (a github.com URL, or a host listed under pr_hosts in the registry) or an issue. Never infer the PR from a branch name.",
		parameters: z.object({ rounds: z.array(z.string()), pr_url: z.string().optional(), issue: z.string().optional() }),
		async execute(_id, params) {
			const event = link(params.rounds, params, "omp");
			return text(`Linked ${event.rounds.length} round(s)${event.pr ? ` to ${event.pr.url}` : ""}${event.issue ? ` to ${event.issue}` : ""}.`);
		},
	});

	pi.registerTool({
		name: "decision_list",
		label: "Decision List",
		description: "List recent decision rounds with their ids, newest first.",
		parameters: z.object({ project: z.string().optional(), limit: z.number().optional() }),
		async execute(_id, params) {
			return text(list(params));
		},
	});

	pi.registerCommand("decisions", {
		description: "Show where this project's decision view is",
		handler: async (_args, ctx) => {
			const project = resolveProject(provenance(ctx, "command"), loadRegistry()) ?? INBOX;
			ctx.ui.notify(`Decisions for ${project}: ${viewPath(project)}`, "info");
		},
	});
}
