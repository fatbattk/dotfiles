#!/usr/bin/env bun
// stdio MCP server for harnesses without a capture hook (Qlaw, pi, others).
// Newline-delimited JSON-RPC; no SDK dependency.
import { createInterface } from "node:readline";
import { annotate, gitProvenance, link, list, recordDecision, relate } from "./ops.ts";
import type { Provenance } from "./schema.ts";

const ids = { type: "array", items: { type: "string" } } as const;
const strings = { type: "array", items: { type: "string" } } as const;

const TOOLS = [
	{
		name: "decision_record",
		description:
			"Record a decision the user made: the question, every option offered, the option(s) you explicitly recommended, and what the user picked. Call it after each answered question, and when a decision is settled in chat. Pass supersedes when this replaces an earlier round, parent when it is a follow-up to one.",
		inputSchema: {
			type: "object",
			properties: {
				question: { type: "string" },
				options: strings,
				recommended: strings,
				picked: strings,
				other_text: { type: "string", description: "Free-text answer that matched no option" },
				note: { type: "string", description: "The user's note on their pick" },
				recommendation_rationale: { type: "string", description: "Why you recommended what you did" },
				decision_rationale: { type: "string", description: "Why the choice was adopted, only as the user stated it; never your recommendation's reason" },
				header: { type: "string" },
				harness: { type: "string", description: "Your harness name, e.g. qlaw" },
				project: { type: "string", description: "Project key; omit to resolve it from repo" },
				repo: { type: "string", description: "owner/repo you are working in" },
				repo_path: { type: "string", description: "Path inside the repo, for monorepos" },
				branch: { type: "string" },
				session: { type: "string" },
				cwd: { type: "string", description: "Local checkout path, when the server can read it" },
				supersedes: { type: "string", description: "Round id this replaces" },
				parent: { type: "string", description: "Round id this is a follow-up to" },
			},
			required: ["question", "harness"],
		},
	},
	{
		name: "decision_relate",
		description: "Add an explicit edge between two recorded rounds: supersedes (round replaces target) or parent (round is a follow-up to target).",
		inputSchema: {
			type: "object",
			properties: {
				round: { type: "string" },
				relation: { type: "string", enum: ["supersedes", "parent"] },
				target: { type: "string" },
				harness: { type: "string" },
			},
			required: ["round", "relation", "target"],
		},
	},
	{
		name: "decision_annotate",
		description:
			"Add rationale to a recorded round. recommendation_rationale: why you recommended what you did. decision_rationale: why the picked option was adopted, only when the user stated it; never copy your recommendation's reason.",
		inputSchema: {
			type: "object",
			properties: {
				round: { type: "string" },
				recommendation_rationale: { type: "string" },
				decision_rationale: { type: "string" },
				harness: { type: "string" },
			},
			required: ["round"],
		},
	},
	{
		name: "decision_link",
		description: "Attach rounds to a confirmed PR (a github.com URL, or a host listed under pr_hosts in the registry) or an issue. Never infer the PR from a branch name.",
		inputSchema: {
			type: "object",
			properties: { rounds: ids, pr_url: { type: "string" }, issue: { type: "string" }, harness: { type: "string" } },
			required: ["rounds"],
		},
	},
	{
		name: "decision_list",
		description: "List recent decision rounds with their ids, newest first.",
		inputSchema: { type: "object", properties: { project: { type: "string" }, limit: { type: "number" } } },
	},
];

type Args = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const arr = (value: unknown) => (Array.isArray(value) ? value.map(String) : undefined);

function call(name: string, args: Args): string {
	switch (name) {
		case "decision_record": {
			const cwd = str(args.cwd);
			const provenance: Provenance = {
				harness: str(args.harness) ?? "mcp",
				source: "agent",
				...(cwd ? { cwd, ...gitProvenance(cwd) } : {}),
			};
			for (const [key, field] of [
				["repo", "repo"],
				["repo_path", "repoPath"],
				["branch", "branch"],
				["session", "session"],
			] as const) {
				const value = str(args[key]);
				if (value) provenance[field] = value;
			}
			const { round } = recordDecision(
				{
					question: String(args.question),
					options: arr(args.options),
					recommended: arr(args.recommended),
					picked: arr(args.picked),
					other_text: str(args.other_text),
					note: str(args.note),
					recommendation_rationale: str(args.recommendation_rationale),
					decision_rationale: str(args.decision_rationale),
					header: str(args.header),
					project: str(args.project),
					supersedes: str(args.supersedes),
					parent: str(args.parent),
				},
				provenance,
			);
			return `Recorded round ${round.id}.`;
		}
		case "decision_relate": {
			const relation = args.relation === "parent" ? "parent" : "supersedes";
			relate(String(args.round), relation, String(args.target), str(args.harness) ?? "mcp");
			return `Related ${args.round} ${relation} ${args.target}.`;
		}
		case "decision_annotate":
			annotate(
				{ round: String(args.round), recommendation_rationale: str(args.recommendation_rationale), decision_rationale: str(args.decision_rationale) },
				str(args.harness) ?? "mcp",
			);
			return `Annotated ${args.round}.`;
		case "decision_link": {
			const event = link(arr(args.rounds) ?? [], { pr_url: str(args.pr_url), issue: str(args.issue) }, str(args.harness) ?? "mcp");
			return `Linked ${event.rounds.length} round(s)${event.pr ? ` to ${event.pr.url}` : ""}${event.issue ? ` to ${event.issue}` : ""}.`;
		}
		case "decision_list":
			return list({ project: str(args.project), limit: typeof args.limit === "number" ? args.limit : undefined });
		default:
			throw new Error(`Unknown tool: ${name}`);
	}
}

interface Request {
	id?: string | number;
	method: string;
	params?: Args;
}

function handle(request: Request): unknown {
	switch (request.method) {
		case "initialize":
			return {
				protocolVersion: str(request.params?.protocolVersion) ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "decision-log", version: "1.0.0" },
			};
		case "ping":
			return {};
		case "tools/list":
			return { tools: TOOLS };
		case "tools/call": {
			const params = request.params ?? {};
			try {
				return { content: [{ type: "text", text: call(String(params.name), (params.arguments as Args) ?? {}) }] };
			} catch (error) {
				return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
			}
		}
		default:
			throw Object.assign(new Error(`Method not found: ${request.method}`), { code: -32601 });
	}
}

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

for await (const line of createInterface({ input: process.stdin })) {
	if (!line.trim()) continue;
	let request: Request;
	try {
		request = JSON.parse(line);
	} catch {
		send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		continue;
	}
	if (request.id === undefined) continue; // notification
	try {
		send({ jsonrpc: "2.0", id: request.id, result: handle(request) });
	} catch (error) {
		const code = (error as { code?: number }).code ?? -32603;
		send({ jsonrpc: "2.0", id: request.id, error: { code, message: error instanceof Error ? error.message : String(error) } });
	}
}
