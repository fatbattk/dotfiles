// Turns question-tool payloads into rounds. Pure functions: no I/O, so each
// harness adapter only gathers provenance and calls these.
import type { PrRef, Provenance, RoundEvent, RoundNote, RoundOption } from "./schema.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { stableId } from "./store.ts";

interface FieldOption {
	label: string;
	value: string;
	recommended: boolean;
	preselected: boolean;
	/** `data-rationale` on a recommended option: why the asker recommended it. Ignored on other options. */
	rationale?: string;
}

interface ChoiceField {
	name: string;
	type: "radio" | "checkbox" | "select" | "card";
	multi: boolean;
	options: FieldOption[];
	/** The form's prose between the previous choice control and this one: what the user read before answering. */
	context?: string;
}

/**
 * Text inside these is a control's own text, never context. `textarea` holds
 * typed (possibly secret) text; a swipe `card`'s text is its own prompt.
 * `label` and `select` are hidden by their own handlers: lol-html keeps one
 * end-tag handler per element.
 */
const NOT_CONTEXT = ["legend", "textarea", "button", "script", "style", "card"];
/** Elements that start a new line of context. */
const BLOCKS = ["p", "pre", "div", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "br", "tr"];
const MAX_CONTEXT = 4000;

/** Whitespace collapsed per line, `pre` blocks kept verbatim, blank lines dropped. */
function cleanContext(parts: { text: string; pre: boolean }[]): string | undefined {
	const raw = parts.map(part => (part.pre ? part.text : part.text.replace(/[ \t\r\n]+/g, " "))).join("");
	const text = raw
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => line.trim())
		.join("\n")
		.trim();
	if (!text) return undefined;
	return text.length > MAX_CONTEXT ? `${text.slice(0, MAX_CONTEXT)}…` : text;
}

const truthyAttr = (value: string | null) => value !== null && value !== "false";

/** The asker's stated reason, read only from an option it marked recommended. */
const rationaleAttr = (element: { getAttribute(name: string): string | null }, recommended: boolean) => {
	const text = recommended ? element.getAttribute("data-rationale")?.trim() : undefined;
	return text ? { rationale: text } : {};
};

/**
 * Reads the choice controls of an omp `ask` form: radio and checkbox groups,
 * selects, and swipe cards, each with the prose shown before it. Text,
 * password, hidden and textarea controls are not decisions and are ignored
 * entirely, so their values can never be recorded.
 */
export function parseAskForm(html: string): ChoiceField[] {
	const fields = new Map<string, ChoiceField>();
	let prose: { text: string; pre: boolean }[] = [];
	const field = (name: string, type: ChoiceField["type"], multi: boolean) => {
		let entry = fields.get(name);
		if (!entry) {
			entry = { name, type, multi, options: [] };
			const context = cleanContext(prose);
			if (context) entry.context = context;
			prose = [];
			fields.set(name, entry);
		}
		return entry;
	};
	let label: { text: string; options: FieldOption[] } | undefined;
	let selectField: ChoiceField | undefined;
	let option: { option: FieldOption; text: string } | undefined;
	let deck: { yes: string | null; no: string | null } | undefined;
	let hidden = 0;
	let pre = 0;

	new HTMLRewriter()
		.on(NOT_CONTEXT.join(","), {
			element(element) {
				if (element.selfClosing || !element.canHaveContent) return;
				hidden++;
				element.onEndTag(() => {
					hidden--;
				});
			},
		})
		.on(BLOCKS.join(","), {
			element(element) {
				prose.push({ text: "\n", pre: true });
				if (element.tagName !== "pre" || element.selfClosing || !element.canHaveContent) return;
				pre++;
				element.onEndTag(() => {
					pre--;
					prose.push({ text: "\n", pre: true });
				});
			},
		})
		.on("label", {
			element(element) {
				label = { text: "", options: [] };
				hidden++;
				element.onEndTag(() => {
					hidden--;
					const text = label?.text.replace(/\s+/g, " ").trim();
					for (const pending of label?.options ?? []) if (text) pending.label = text;
					label = undefined;
				});
			},
		})
		.on("input", {
			element(element) {
				const type = (element.getAttribute("type") ?? "text").toLowerCase();
				const name = element.getAttribute("name");
				if (!name || (type !== "radio" && type !== "checkbox") || element.hasAttribute("disabled")) return;
				const value = element.getAttribute("value") ?? "on";
				const recommended = truthyAttr(element.getAttribute("data-recommended"));
				const entry: FieldOption = {
					label: value,
					value,
					recommended,
					preselected: element.hasAttribute("checked"),
					...rationaleAttr(element, recommended),
				};
				field(name, type, type === "checkbox").options.push(entry);
				label?.options.push(entry);
			},
		})
		.on("select", {
			element(element) {
				hidden++;
				const name = element.getAttribute("name");
				if (name) selectField = field(name, "select", element.hasAttribute("multiple"));
				element.onEndTag(() => {
					hidden--;
					selectField = undefined;
				});
			},
		})
		.on("option", {
			element(element) {
				if (!selectField || element.hasAttribute("disabled")) return;
				const recommended = truthyAttr(element.getAttribute("data-recommended"));
				const entry: FieldOption = {
					label: element.getAttribute("value") ?? "",
					value: element.getAttribute("value") ?? "",
					recommended,
					preselected: element.hasAttribute("selected"),
					...rationaleAttr(element, recommended),
				};
				selectField.options.push(entry);
				option = { option: entry, text: "" };
				element.onEndTag(() => {
					if (!option) return;
					const text = option.text.replace(/\s+/g, " ").trim();
					if (text) option.option.label = text;
					if (!option.option.value) option.option.value = text;
					option = undefined;
				});
			},
		})
		.on("booldeck", {
			element(element) {
				deck = { yes: element.getAttribute("yes"), no: element.getAttribute("no") };
			},
		})
		.on("card", {
			element(element) {
				const name = element.getAttribute("name");
				if (!name) return;
				const yes = element.getAttribute("yes") ?? deck?.yes ?? "Yes";
				const no = element.getAttribute("no") ?? deck?.no ?? "No";
				const recommended = element.getAttribute("data-recommended");
				const yesRecommended = recommended === "true" || recommended === yes;
				const noRecommended = recommended === "false" || recommended === no;
				field(name, "card", false).options.push(
					{ label: yes, value: "true", recommended: yesRecommended, preselected: false, ...rationaleAttr(element, yesRecommended) },
					{ label: no, value: "false", recommended: noRecommended, preselected: false, ...rationaleAttr(element, noRecommended) },
				);
			},
		})
		.onDocument({
			text(chunk) {
				if (label) label.text += chunk.text;
				if (option) option.text += chunk.text;
				if (hidden === 0) prose.push({ text: chunk.text, pre: pre > 0 });
			},
		})
		.transform(html);

	return [...fields.values()].filter(entry => entry.options.length > 0);
}

/** Parses the first balanced JSON object in `text`, or undefined. */
function firstJsonObject(text: string): Record<string, unknown> | undefined {
	const start = text.indexOf("{");
	if (start < 0) return undefined;
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === '"') inString = false;
		} else if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}" && --depth === 0) {
			try {
				return JSON.parse(text.slice(start, i + 1));
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("\n");
}

function baseRound(id: string, provenance: Provenance): Omit<RoundEvent, "kind" | "question" | "options" | "recommended" | "preselected" | "picked" | "outcome"> {
	return { v: SCHEMA_VERSION, type: "round", id, at: new Date().toISOString(), provenance };
}

export interface AskResult {
	toolCallId: string;
	input: unknown;
	content: unknown;
	details: unknown;
	isError: boolean;
}

interface AskAnswerDetail {
	name: string;
	question: string;
	answer: string;
}

interface AskNoteDetail {
	name: string;
	option: string;
	unchosen?: boolean;
	text: string;
}

/**
 * Joins the reasons the asker gave on its recommended options, or undefined.
 * Only explicit per-option reasons count; descriptions and context never do.
 */
function recommendationRationale(reasons: (string | undefined)[]): string | undefined {
	const unique = [...new Set(reasons.filter((reason): reason is string => Boolean(reason)))];
	return unique.length > 0 ? unique.join(" / ") : undefined;
}

export interface AskCapture {
	rounds: RoundEvent[];
	/** Set when the ask was answered but its answer could not be read; no rounds are returned then. */
	problem?: string;
}

/**
 * One round per choice control of a submitted (or timed-out) omp `ask`.
 * Cancelled asks throw in omp and never reach here; errors record nothing.
 * A submitted answer whose JSON cannot be read records nothing and reports a
 * problem, so a format change is never written as every choice being skipped.
 */
export function roundsFromAsk(result: AskResult, provenance: Provenance): AskCapture {
	if (result.isError) return { rounds: [] };
	const html = result.input && typeof result.input === "object" && "html" in result.input ? result.input.html : undefined;
	if (typeof html !== "string") return { rounds: [] };
	const fields = parseAskForm(html);
	if (fields.length === 0) return { rounds: [] };

	const details = (result.details ?? {}) as { answers?: AskAnswerDetail[]; notes?: AskNoteDetail[]; timedOut?: boolean };
	const text = textOf(result.content);
	const timedOut = details.timedOut === true || text.startsWith("No answer before the timeout");
	const parsed = firstJsonObject(text);
	if (!parsed && !timedOut) {
		return { rounds: [], problem: `could not read the answer to ask ${result.toolCallId} (no answer JSON in its result); nothing recorded` };
	}
	const values = parsed ?? {};

	const rounds = fields.map(field => {
		const value = values[field.name];
		const raw = value === undefined ? [] : Array.isArray(value) ? value.map(String) : [String(value)];
		const picked: string[] = [];
		const other: string[] = [];
		for (const entry of raw) {
			const match = field.options.find(option => option.value === entry);
			if (match) picked.push(match.label);
			else other.push(entry);
		}
		const notes: RoundNote[] = (details.notes ?? [])
			.filter(note => note.name === field.name)
			.map(note => ({ option: note.option, chosen: !note.unchosen, text: note.text }));
		const round: RoundEvent = {
			...baseRound(stableId("r", provenance.session ?? "", result.toolCallId, field.name), provenance),
			kind: "choice",
			question: details.answers?.find(answer => answer.name === field.name)?.question ?? field.name,
			options: field.options.map(({ label, value: optionValue }) => ({ label, value: optionValue })),
			recommended: field.options.filter(option => option.recommended).map(option => option.label),
			preselected: field.options.filter(option => option.preselected).map(option => option.label),
			picked,
			outcome: timedOut ? "timed_out" : raw.length === 0 ? "skipped" : "submitted",
		};
		if (field.context) round.context = field.context;
		if (field.multi) round.multi = true;
		if (other.length > 0) round.otherText = other.join(", ");
		if (notes.length > 0) round.notes = notes;
		const rationale = recommendationRationale(field.options.map(option => option.rationale));
		if (rationale) round.recommendationRationale = rationale;
		return round;
	});
	return { rounds };
}

/** A question shown on a bb card, waiting for its answer to arrive as a later message. */
export interface PendingCardQuestion {
	toolCallId: string;
	question: string;
	header?: string;
	context?: string;
	options: RoundOption[];
	recommended: string[];
	recommendationRationale?: string;
	multi: boolean;
}

interface CardQuestionInput {
	question?: unknown;
	header?: unknown;
	context?: unknown;
	multiSelect?: unknown;
	options?: { label?: unknown; description?: unknown; recommended?: unknown }[];
}

/**
 * bb's card schema drops unknown option keys before hooks see the call, so the
 * asker's reason travels as a marked line in the question's context, which the
 * user also sees. Only this marker counts; the rest of the context never does.
 */
const WHY_RECOMMENDED = /^Why recommended:[ \t]*(\S.*)$/im;

/** Questions from a bb AskUserQuestion tool_call input. */
export function pendingFromCard(toolCallId: string, input: unknown): PendingCardQuestion[] {
	const questions = input && typeof input === "object" && "questions" in input ? input.questions : undefined;
	if (!Array.isArray(questions)) return [];
	return (questions as CardQuestionInput[])
		.filter(q => typeof q.question === "string")
		.map(q => {
			const options = (q.options ?? [])
				.filter(option => typeof option.label === "string")
				.map(option => ({
					label: option.label as string,
					...(typeof option.description === "string" ? { description: option.description } : {}),
				}));
			const recommended = (q.options ?? []).filter(option => option.recommended === true && typeof option.label === "string");
			const rationale = recommended.length > 0 && typeof q.context === "string" ? q.context.match(WHY_RECOMMENDED)?.[1].trim() : undefined;
			return {
				toolCallId,
				question: q.question as string,
				...(typeof q.header === "string" ? { header: q.header } : {}),
				...(typeof q.context === "string" ? { context: q.context } : {}),
				options,
				recommended: recommended.map(option => option.label as string),
				...(rationale ? { recommendationRationale: rationale } : {}),
				multi: q.multiSelect === true,
			};
		});
}

const CARD_ANSWER_PREFIX = "Your earlier AskUserQuestion tool call has finished.";

export interface CardAnswer {
	questions: { question: string; options: RoundOption[]; multi: boolean }[];
	answers: Record<string, string>;
	/** Option notes by question, then option label (bb's `annotations[q].optionNotes`). */
	optionNotes: Record<string, Record<string, string>>;
}

export type CardAnswerParse = { answer: CardAnswer } | { problem: string } | undefined;

/**
 * The answer bb delivers as a user message once a card is submitted. Undefined
 * for any other message; a problem when the message is a card answer whose
 * payload cannot be read (a confirmed capture failure).
 */
export function parseCardAnswer(messageText: string): CardAnswerParse {
	if (!messageText.startsWith(CARD_ANSWER_PREFIX)) return undefined;
	const payload = firstJsonObject(messageText.slice(CARD_ANSWER_PREFIX.length));
	const questions = payload && Array.isArray(payload.questions) ? (payload.questions as unknown[]) : undefined;
	const answers = payload?.answers;
	// The envelope must name every answered question, or answers could not be matched to cards and would vanish.
	const valid =
		questions !== undefined &&
		typeof answers === "object" &&
		answers !== null &&
		questions.every(q => q !== null && typeof q === "object" && typeof (q as CardQuestionInput).question === "string") &&
		Object.keys(answers).every(key => questions.some(q => (q as CardQuestionInput).question === key));
	if (!valid) return { problem: "a bb card answer arrived but its payload could not be read; nothing recorded" };
	return {
		answer: {
			questions: (questions as CardQuestionInput[]).map(q => ({
				question: q.question as string,
				options: (Array.isArray(q.options) ? q.options : []).filter(o => o && typeof o.label === "string").map(o => ({ label: o.label as string })),
				multi: q.multiSelect === true,
			})),
			answers: Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, String(value)])),
			optionNotes: Object.fromEntries(
				Object.entries((payload.annotations ?? {}) as Record<string, { optionNotes?: Record<string, unknown> }>).map(([question, annotation]) => [
					question,
					Object.fromEntries(Object.entries(annotation?.optionNotes ?? {}).map(([label, text]) => [label, String(text)])),
				]),
			),
		},
	};
}

const labelSet = (options: RoundOption[]) =>
	options
		.map(option => option.label)
		.sort()
		.join("\u0000");

/**
 * Index of the one pending card this answered question belongs to: same text
 * and same option labels. -1 when none or several match, so a delayed or
 * replayed answer never takes another card's recommendation.
 */
function matchPendingCard(queue: PendingCardQuestion[], question: CardAnswer["questions"][number]): number {
	const labels = labelSet(question.options);
	let found = -1;
	for (let i = 0; i < queue.length; i++) {
		if (queue[i].question !== question.question || labelSet(queue[i].options) !== labels) continue;
		if (found >= 0) return -1;
		found = i;
	}
	return found;
}

/** Round id for an answered card question: stable per answer message, so a replay maps to the same round. */
export const cardRoundId = (provenance: Provenance, answerKey: string, question: string) => stableId("r", provenance.session ?? "", answerKey, question);

/**
 * Rounds for the questions of an answer message that each match exactly one
 * pending card, and the queue without those cards. Questions whose round id is
 * in `recorded` are replays: skipped before matching, so they never consume a
 * newer identical card. Other questions with no unique pending card (asked
 * before a restart, or ambiguous) produce no round and are returned as `lost`.
 */
export function takeCardAnswers(
	queue: PendingCardQuestion[],
	answer: CardAnswer,
	answerKey: string,
	provenance: Provenance,
	recorded: ReadonlySet<string>,
): { rounds: RoundEvent[]; remaining: PendingCardQuestion[]; lost: string[] } {
	const consumed = new Set<number>();
	const rounds: RoundEvent[] = [];
	const lost: string[] = [];
	for (const question of answer.questions) {
		if (recorded.has(cardRoundId(provenance, answerKey, question.question))) continue;
		const remaining = queue.map((item, index) => ({ item, index })).filter(({ index }) => !consumed.has(index));
		const found = matchPendingCard(
			remaining.map(({ item }) => item),
			question,
		);
		if (found < 0) {
			lost.push(question.question);
			continue;
		}
		const index = remaining[found].index;
		consumed.add(index);
		rounds.push(roundFromCard(queue[index], answer.answers[question.question], answer.optionNotes[question.question] ?? {}, answerKey, provenance));
	}
	return { rounds, remaining: queue.filter((_, index) => !consumed.has(index)), lost };
}

/** Round for one answered card question, from the pending card it was matched to. */
function roundFromCard(
	pending: PendingCardQuestion,
	answer: string | undefined,
	optionNotes: Record<string, string>,
	/** Stable per answer message (its timestamp), so a replayed message maps to the same round. */
	answerKey: string,
	provenance: Provenance,
): RoundEvent {
	const labels = new Set(pending.options.map(option => option.label));
	let picked: string[] = [];
	let otherText: string | undefined;
	if (answer !== undefined) {
		const parts = answer.split(/,\s*/);
		if (labels.has(answer)) picked = [answer];
		else if (parts.length > 1 && parts.every(part => labels.has(part))) picked = parts;
		else otherText = answer;
	}
	const round: RoundEvent = {
		...baseRound(cardRoundId(provenance, answerKey, pending.question), provenance),
		kind: "choice",
		question: pending.question,
		options: pending.options,
		recommended: pending.recommended,
		// bb starts a single-select card on its recommended option, so that is the default the user saw.
		preselected: pending.multi ? [] : pending.recommended.slice(0, 1),
		picked,
		outcome: answer === undefined ? "skipped" : "submitted",
	};
	if (pending.header) round.header = pending.header;
	if (pending.context) round.context = pending.context;
	if (pending.multi) round.multi = true;
	if (pending.recommendationRationale) round.recommendationRationale = pending.recommendationRationale;
	if (otherText !== undefined) round.otherText = otherText;
	const notes = Object.entries(optionNotes).map(([option, text]) => ({ option, chosen: picked.includes(option), text }));
	if (notes.length > 0) round.notes = notes;
	return round;
}

/**
 * PR links in `text`: github.com, plus each domain in the registry's
 * `pr_hosts` (domain → the short host key stored on the PR).
 */
export function prRefsIn(text: string, prHosts: Record<string, string> = {}): PrRef[] {
	const hosts: Record<string, string> = { "github.com": "github", ...prHosts };
	const domains = Object.keys(hosts).map(domain => domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const pattern = new RegExp(`https://(${domains.join("|")})/([\\w.-]+/[\\w.-]+)/pull/(\\d+)`, "g");
	const refs = new Map<string, PrRef>();
	for (const match of text.matchAll(pattern)) {
		refs.set(match[0], { host: hosts[match[1]], repo: match[2], number: Number(match[3]), url: match[0] });
	}
	return [...refs.values()];
}

/**
 * Whether `command` runs `gh pr create` or one of the registry's
 * `pr_commands`, matched word by word with any whitespace between words.
 */
export function createsPr(command: string, prCommands: string[] = []): boolean {
	return ["gh pr create", ...prCommands].some(prefix => {
		const words = prefix.trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
		return new RegExp(`(?:^|[\\s;&|(])${words.join("\\s+")}(?=$|\\s|[;&|)])`).test(command);
	});
}
