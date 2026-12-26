import { stringify } from "yaml";
import { loadSettingsFromGitHub } from "./load.js";
import { keychainService, type Settings } from "./schema.js";

export type IdentityKind = "apps" | "tokens";

export interface ProposalBoard {
	project: number;
	columns: string[];
	repos: string[];
	fields?: FieldMap;
}

type SettingsAppIdentity = Extract<
	Settings["identities"][string],
	{ mode: "app" }
>;

export interface KeptApp {
	name: string;
	identity: SettingsAppIdentity;
}

export type KeptApps = Partial<Record<"build" | "review", KeptApp>>;

export interface ProposalInput {
	owner: string;
	ownerType: "organization" | "user";
	boards: ProposalBoard[];
	identities: IdentityKind;
	buildAppId?: number;
	reviewAppId?: number;
	kept?: KeptApps;
}

const states = [
	{
		state: "triage",
		column: "Triage",
		names: ["triage", "inbox", "new", "needs triage", "untriaged"],
	},
	{
		state: "backlog",
		column: "Backlog",
		names: ["backlog"],
	},
	{
		state: "ready",
		column: "Ready",
		names: ["ready", "todo", "to do", "up next", "ready for development"],
	},
	{
		state: "development",
		column: "In progress",
		names: ["in progress", "in development", "development", "doing", "wip"],
	},
	{
		state: "review",
		column: "In review",
		names: ["in review", "review", "code review", "needs review"],
	},
	{
		state: "approved",
		column: "Approved",
		names: ["approved", "accepted", "ready to merge", "ready for merge"],
	},
	{
		state: "escalated",
		column: "Escalated",
		names: ["escalated", "blocked", "on hold", "needs input"],
	},
	{
		state: "done",
		column: "Done",
		names: ["done", "complete", "completed", "closed", "shipped", "released"],
	},
];

const normal = (column: string) =>
	column
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

export function mapColumns(columns: string[]) {
	const used = new Set<string>();
	const statuses: Record<string, string> = {};
	const added: { state: string; column: string }[] = [];
	for (const { state, column, names } of states) {
		const found = names
			.map((name) =>
				columns.find((entry) => !used.has(entry) && normal(entry) === name),
			)
			.find((entry) => entry !== undefined);
		if (found === undefined) {
			added.push({ state, column });
			statuses[state] = column;
		} else {
			used.add(found);
			statuses[state] = found;
		}
	}
	return {
		statuses,
		added,
		unmapped: columns.filter((column) => !used.has(column)),
	};
}

export type FieldMap = Partial<Record<LogicalField, string>>;

type LogicalField = (typeof scoringFields)[number]["logical"];

const scoringFields = [
	{
		logical: "priority",
		type: "NUMBER",
		names: ["priority", "wsjf", "wsjf score", "priority score"],
	},
	{
		logical: "business_value",
		type: "SINGLE_SELECT",
		names: ["business value", "user business value", "value", "bv"],
	},
	{
		logical: "time_criticality",
		type: "SINGLE_SELECT",
		names: [
			"time criticality",
			"time critical",
			"time sensitive",
			"time sensitivity",
			"urgency",
			"tc",
		],
	},
	{
		logical: "risk_reduction",
		type: "SINGLE_SELECT",
		names: [
			"risk reduction",
			"risk reduction opportunity enablement",
			"risk reduction and opportunity enablement",
			"rr oe",
			"rroe",
			"rr",
		],
	},
	{
		logical: "job_size",
		type: "SINGLE_SELECT",
		names: ["job size", "size", "effort", "complexity", "js"],
	},
] as const;

const defaultPriorityField = "Priority";

export function mapFields(fields: { name: string; type: string }[]) {
	const map: FieldMap = {};
	const ambiguous: { logical: LogicalField; names: string[] }[] = [];
	const wrongType: {
		logical: LogicalField;
		name: string;
		type: string;
		used?: string;
	}[] = [];
	const unrecognised: LogicalField[] = [];
	const matched = new Set<string>();
	let priorityFound = false;
	for (const { logical, type, names } of scoringFields) {
		const found = fields.filter((field) =>
			(names as readonly string[]).includes(normal(field.name)),
		);
		for (const field of found) matched.add(field.name);
		const writable = found.filter((field) => field.type === type);
		const [only] = writable;
		if (writable.length > 1) {
			ambiguous.push({ logical, names: writable.map((field) => field.name) });
		} else if (only !== undefined && only.name !== defaultPriorityField) {
			map[logical] = only.name;
		}
		const used = writable.length === 1 ? only?.name : undefined;
		for (const field of found.filter((entry) => entry.type !== type)) {
			wrongType.push({
				logical,
				...field,
				...(used === undefined ? {} : { used }),
			});
		}
		if (logical === "priority") priorityFound = writable.length > 0;
		else if (found.length === 0) unrecognised.push(logical);
	}
	const others = (type: string, skipped: string[]) =>
		fields
			.filter(
				(field) =>
					field.type === type &&
					!matched.has(field.name) &&
					!skipped.includes(field.name.toLowerCase()),
			)
			.map((field) => field.name);
	return {
		fields: Object.keys(map).length > 0 ? map : undefined,
		ambiguous,
		wrongType,
		unrecognised,
		candidatesFound: matched.size > 0,
		otherSingleSelects: others("SINGLE_SELECT", ["status"]),
		otherNumbers: priorityFound ? [] : others("NUMBER", ["estimate"]),
	};
}

export const appIdentity = (owner: string, name: string, appId?: number) => ({
	mode: "app",
	appId: appId ?? null,
	privateKey: {
		keychain: {
			service: keychainService,
			account: `${owner.toLowerCase()}/${name}`,
		},
		env: `${name.toUpperCase().replace(/-/g, "_")}_KEY`,
	},
});

const tokenIdentity = (env: string) => ({ mode: "token", env });

export function keptApps(settings: Settings | null): KeptApps {
	const kept: KeptApps = {};
	if (settings === null) return kept;
	for (const kind of ["build", "review"] as const) {
		const role = Object.values(settings.roles).find(
			(entry) => entry.kind === kind,
		);
		if (
			role === undefined ||
			!Object.hasOwn(settings.identities, role.identity)
		)
			continue;
		const identity = settings.identities[role.identity];
		if (identity?.mode === "app")
			kept[kind] = { name: role.identity, identity };
	}
	return kept;
}

function identitiesFor(input: ProposalInput) {
	if (input.identities === "apps") {
		const { build, review } = input.kept ?? {};
		const buildName = build?.name ?? "build-app";
		const reviewName = review?.name ?? "review-app";
		return {
			build: buildName,
			review: reviewName,
			identities: {
				[buildName]:
					build?.identity ??
					appIdentity(input.owner, buildName, input.buildAppId),
				[reviewName]:
					review?.identity ??
					appIdentity(input.owner, reviewName, input.reviewAppId),
			},
		};
	}
	return {
		build: "build-token",
		review: "review-token",
		identities: {
			"build-token": tokenIdentity("BUILD_TOKEN"),
			"review-token": tokenIdentity("REVIEW_TOKEN"),
		},
	};
}

export function buildProposal(input: ProposalInput) {
	const { build, review, identities } = identitiesFor(input);
	return {
		proposal: {
			boards: input.boards.map(({ project, columns, repos, fields }) => ({
				owner: input.owner,
				ownerType: input.ownerType,
				project,
				repos,
				statuses: mapColumns(columns).statuses,
				...(fields === undefined ? {} : { fields }),
			})),
			identities,
			roles: {
				lestrade: {
					kind: "triage",
					identity: build,
					transitions: [
						{ from: "triage", to: "backlog" },
						{ from: "triage", to: "escalated" },
					],
				},
				watson: {
					kind: "build",
					identity: build,
					lane: ["ready", "development"],
					transitions: [
						{ from: "ready", to: "development" },
						{ from: "development", to: "review" },
						{ from: "development", to: "triage" },
						{ from: "approved", to: "review" },
						{ from: "ready", to: "escalated" },
						{ from: "development", to: "escalated" },
						{ from: "review", to: "escalated" },
						{ from: "approved", to: "escalated" },
					],
				},
				holmes: {
					kind: "review",
					identity: review,
					transitions: [
						{ from: "review", to: "approved" },
						{ from: "review", to: "development" },
						{ from: "review", to: "escalated" },
					],
				},
			},
			claims: {
				byField: "Claimed by",
				atField: "Claimed at",
				staleAfterMinutes: 240,
			},
			flare: {},
		},
	};
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function appIdPlaceholders(proposal: Record<string, unknown>): string[] {
	const { identities } = proposal;
	if (!isObject(identities)) return [];
	return Object.entries(identities)
		.filter(
			([, identity]) =>
				isObject(identity) &&
				identity.mode === "app" &&
				identity.appId === null,
		)
		.map(([name]) => name);
}

export async function checkProposal(
	owner: string,
	proposal: Record<string, unknown>,
): Promise<{ file: string | null; needed: string[]; settings: Settings }> {
	const placeholders = appIdPlaceholders(proposal);
	const filled = structuredClone(proposal);
	const identities = filled.identities as Record<string, { appId: unknown }>;
	for (const name of placeholders) {
		const entry = identities[name];
		if (entry !== undefined) entry.appId = 1;
	}
	const text = stringify(filled);
	const settings = (await loadSettingsFromGitHub(owner, {
		readFile: async () => text,
	})) as Settings;
	return {
		file: placeholders.length === 0 ? text : null,
		needed: placeholders.map((name) => `identities.${name}.appId`),
		settings,
	};
}

interface Comparable {
	boards: {
		owner: string;
		project: number;
		repos: string[];
		statuses: Record<string, string>;
		fields?: Record<string, string | undefined>;
	}[];
	identities: Record<string, unknown>;
	roles: Record<string, Record<string, unknown>>;
	claims: Record<string, unknown>;
	flare: Record<string, string>;
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).sort().join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.keys(value)
			.sort()
			.map(
				(key) =>
					`${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

const alike = (first: unknown, second: unknown) =>
	canonical(first) === canonical(second);

const boardKey = (board: { owner: string; project: number }) =>
	`${board.owner.toLowerCase()}#${board.project}`;

const boardName = (board: { owner: string; project: number }) =>
	`${board.owner}#${board.project}`;

const quoted = (value: unknown) =>
	value === undefined ? "nothing" : JSON.stringify(value);

function rolePart(value: unknown): string {
	if (!Array.isArray(value) || value.length === 0) return quoted(value);
	return value
		.map((item) =>
			typeof item === "object" && item !== null
				? `${(item as { from: string }).from} to ${(item as { to: string }).to}`
				: String(item),
		)
		.join(", ");
}

const keysOf = (...records: (object | undefined)[]) =>
	[...new Set(records.flatMap((record) => Object.keys(record ?? {})))].sort();

function differingKeys(
	existing: Record<string, unknown> | undefined,
	proposed: Record<string, unknown> | undefined,
) {
	return keysOf(existing, proposed).filter(
		(key) => !alike(existing?.[key], proposed?.[key]),
	);
}

export function existingFileChanges(
	existing: Comparable,
	proposed: Comparable,
	unplaced: string[] = [],
): string[] {
	const file = "the existing settings file";
	const changes: string[] = [];
	const proposedBoards = new Map(
		proposed.boards.map((board) => [boardKey(board), board]),
	);
	const servedBy = (repository: string) =>
		proposed.boards.find((board) =>
			board.repos.some(
				(entry) => entry.toLowerCase() === repository.toLowerCase(),
			),
		);
	const pending = (repository: string) =>
		unplaced.some((entry) => entry.toLowerCase() === repository.toLowerCase());

	for (const board of existing.boards) {
		const name = boardName(board);
		const match = proposedBoards.get(boardKey(board));
		if (match === undefined) {
			changes.push(
				`The existing settings file has the board ${name} serve ${board.repos.join(", ")}, and this proposal leaves the board out. To keep it, pass ${board.project} in projects with the other boards, or add the board to the proposal.`,
			);
			continue;
		}
		for (const repository of board.repos) {
			if (pending(repository)) continue;
			const other = servedBy(repository);
			if (other === undefined) {
				changes.push(
					`This proposal no longer serves ${repository}, which the board ${name} serves in ${file}.`,
				);
			} else if (boardKey(other) !== boardKey(board)) {
				changes.push(
					`This proposal moves ${repository} from the board ${name} to the board ${boardName(other)}.`,
				);
			}
		}
		for (const state of differingKeys(board.statuses, match.statuses)) {
			changes.push(
				`The board ${name} maps ${state} to ${quoted(board.statuses[state])} in ${file} and to ${quoted(match.statuses[state])} in this proposal.`,
			);
		}
		for (const field of differingKeys(board.fields, match.fields)) {
			changes.push(
				`The board ${name} names the field ${field} ${quoted(board.fields?.[field])} in ${file} and ${quoted(match.fields?.[field])} in this proposal.`,
			);
		}
	}

	for (const name of keysOf(existing.identities)) {
		if (!Object.hasOwn(proposed.identities, name)) {
			changes.push(`This proposal drops the identity ${name} of ${file}.`);
		} else if (!alike(existing.identities[name], proposed.identities[name])) {
			changes.push(`This proposal changes the identity ${name} of ${file}.`);
		}
	}

	for (const name of keysOf(existing.roles, proposed.roles)) {
		const before = Object.hasOwn(existing.roles, name)
			? existing.roles[name]
			: undefined;
		const after = Object.hasOwn(proposed.roles, name)
			? proposed.roles[name]
			: undefined;
		if (after === undefined) {
			changes.push(`This proposal drops the role ${name} of ${file}.`);
		} else if (before === undefined) {
			changes.push(
				`This proposal adds the role ${name}, which ${file} does not have.`,
			);
		} else {
			for (const part of differingKeys(before, after)) {
				changes.push(
					`The role ${name} has the ${part} ${rolePart(before[part])} in ${file} and ${rolePart(after[part])} in this proposal.`,
				);
			}
		}
	}

	for (const key of differingKeys(existing.claims, proposed.claims)) {
		changes.push(
			`The claims setting ${key} is ${quoted(existing.claims[key])} in ${file} and ${quoted(proposed.claims[key])} in this proposal.`,
		);
	}

	for (const name of differingKeys(existing.flare, proposed.flare)) {
		changes.push(
			`The Flare map sends ${JSON.stringify(name)} to ${quoted(existing.flare[name])} in ${file} and to ${quoted(proposed.flare[name])} in this proposal.`,
		);
	}
	return changes;
}
