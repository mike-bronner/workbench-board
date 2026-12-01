import { stringify } from "yaml";
import { loadSettingsFromGitHub } from "./load.js";
import type { Settings } from "./schema.js";

export type IdentityKind = "apps" | "tokens";

export interface ProposalInput {
	owner: string;
	ownerType: "organization" | "user";
	project: number;
	columns: string[];
	repos: string[];
	identities: IdentityKind;
	buildAppId?: number;
	reviewAppId?: number;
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

export const appIdentity = (name: string, appId?: number) => ({
	mode: "app",
	appId: appId ?? null,
	privateKey: {
		keychain: { service: "workbench-board", account: name },
		env: `${name.toUpperCase().replace(/-/g, "_")}_KEY`,
	},
});

const tokenIdentity = (env: string) => ({ mode: "token", env });

function identitiesFor(input: ProposalInput) {
	if (input.identities === "apps") {
		return {
			build: "build-app",
			review: "review-app",
			identities: {
				"build-app": appIdentity("build-app", input.buildAppId),
				"review-app": appIdentity("review-app", input.reviewAppId),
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
	const { statuses, added, unmapped } = mapColumns(input.columns);
	const { build, review, identities } = identitiesFor(input);
	return {
		added,
		unmapped,
		proposal: {
			boards: [
				{
					owner: input.owner,
					ownerType: input.ownerType,
					project: input.project,
					repos: input.repos,
					statuses,
				},
			],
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
