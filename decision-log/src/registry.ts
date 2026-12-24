import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provenance } from "./schema.ts";

/** One way to recognise a project: a repo (optionally a subtree of it) or a bb project id. */
export interface Matcher {
	repo?: string;
	path?: string;
	bb_project?: string;
}

export interface Registry {
	projects: Record<string, Matcher[]>;
	/** Repos that hold many projects: they never fall back to a repo-wide key. */
	monorepos: string[];
	/** PR hosts besides github.com: domain → short host key (`git.example.com: example`). */
	pr_hosts: Record<string, string>;
	/** Commands besides `gh pr create` whose output links this session's rounds to the PR it prints (`hub pull-request`). */
	pr_commands: string[];
}

/** Machine-local, outside the repo, because it names private repos and paths. */
export function registryPath(): string {
	const env = process.env;
	return env.DECISION_LOG_REGISTRY || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "decision-log", "projects.yml");
}

export function loadRegistry(path = registryPath()): Registry {
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { projects: {}, monorepos: [], pr_hosts: {}, pr_commands: [] };
		throw error;
	}
	const raw = (parsed ?? {}) as Partial<Registry>;
	const prHosts = raw.pr_hosts ?? {};
	// PR keys are `<alias>/<repo>#<n>`: a shared alias, or one reusing GitHub's, would merge different PRs.
	const aliases = new Set(["github"]);
	for (const [domain, alias] of Object.entries(prHosts)) {
		if (domain === "github.com" || aliases.has(alias)) {
			throw new Error(`decision-log: pr_hosts in ${path} needs a unique alias per domain, other than github.com/github: ${domain}: ${alias}`);
		}
		aliases.add(alias);
	}
	const prCommands = raw.pr_commands ?? [];
	if (!Array.isArray(prCommands) || prCommands.some(command => typeof command !== "string" || command.trim() === "")) {
		throw new Error(`decision-log: pr_commands in ${path} must be a list of non-empty commands`);
	}
	return { projects: raw.projects ?? {}, monorepos: raw.monorepos ?? [], pr_hosts: prHosts, pr_commands: prCommands };
}

const sameRepo = (a: string | undefined, b: string | undefined) =>
	a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * Maps where a round was made to one project key. Most specific wins: a repo
 * subtree, then a bb project, then a whole repo, then the repo itself as the key
 * (except monorepos). Returns undefined when nothing identifies the project; the
 * round then waits in the inbox until the registry names it.
 */
export function resolveProject(provenance: Provenance, registry: Registry): string | undefined {
	let best: { key: string; rank: number } | undefined;
	const consider = (key: string, rank: number) => {
		if (!best || rank > best.rank) best = { key, rank };
	};
	for (const [key, matchers] of Object.entries(registry.projects)) {
		for (const matcher of matchers) {
			if (matcher.bb_project !== undefined && matcher.bb_project === provenance.bbProject) consider(key, 1);
			if (!sameRepo(matcher.repo, provenance.repo)) continue;
			if (!matcher.path) {
				consider(key, 0.5);
				continue;
			}
			const sub = provenance.repoPath ?? "";
			const prefix = matcher.path.replace(/\/+$/, "");
			// Rank by prefix length so the deepest matching subtree wins over shallower ones.
			if (sub === prefix || sub.startsWith(`${prefix}/`)) consider(key, 2 + prefix.length);
		}
	}
	if (best) return best.key;
	if (provenance.repo && !registry.monorepos.some(repo => sameRepo(repo, provenance.repo))) return provenance.repo;
	return undefined;
}
