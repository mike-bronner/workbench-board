import { laneOf } from "../board/model.js";
import type { Settings } from "./schema.js";

type Kind = Settings["roles"][string]["kind"];

interface TeamRole {
	kind: Kind;
	lane?: string[];
	transitions: { from: string; to: string }[];
}

export const logicalStates = [
	"triage",
	"backlog",
	"ready",
	"development",
	"review",
	"approved",
	"escalated",
	"done",
];

export const teamRoles: Record<string, TeamRole> = {
	lestrade: {
		kind: "triage",
		transitions: [
			{ from: "triage", to: "backlog" },
			{ from: "triage", to: "escalated" },
		],
	},
	watson: {
		kind: "build",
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
		transitions: [
			{ from: "review", to: "approved" },
			{ from: "review", to: "development" },
			{ from: "review", to: "escalated" },
		],
	},
};

const listed = (states: string[]) =>
	states.length === 0 ? "empty" : states.join(", ");

export function teamDifferences(
	settings: Settings,
	statuses: Record<string, string>,
): string[] {
	const differences = logicalStates
		.filter((state) => !Object.hasOwn(statuses, state))
		.map((state) => `the board maps no Status column to the state "${state}"`);
	for (const [name, wanted] of Object.entries(teamRoles)) {
		const role = Object.hasOwn(settings.roles, name)
			? settings.roles[name]
			: undefined;
		if (role === undefined) {
			differences.push(`the settings have no role ${name}`);
			continue;
		}
		if (role.kind !== wanted.kind) {
			differences.push(
				`the role ${name} has the kind ${role.kind}, and the team needs ${wanted.kind}`,
			);
		}
		const lane = laneOf(settings, name);
		const wantedLane = wanted.lane ?? [
			...new Set(wanted.transitions.map(({ from }) => from)),
		];
		if (
			lane.length !== wantedLane.length ||
			wantedLane.some((state) => !lane.includes(state))
		) {
			differences.push(
				`the lane of ${name} is ${listed(lane)}, and the team needs ${listed(wantedLane)}`,
			);
		}
		for (const { from, to } of wanted.transitions) {
			if (
				!role.transitions.some(
					(transition) => transition.from === from && transition.to === to,
				)
			) {
				differences.push(
					`${name} cannot move from ${from} to ${to}, which the team needs`,
				);
			}
		}
	}
	return differences;
}

export function loginDifferences(
	settings: Settings,
	logins: Map<string, string | null>,
	setupLogin: string | null | undefined,
): string[] {
	const differences: string[] = [];
	for (const [name, role] of Object.entries(settings.roles)) {
		const login = logins.get(name);
		if (role.kind !== "review" || login === null || login === undefined) {
			continue;
		}
		const same = (other: string | null | undefined) =>
			other?.toLowerCase() === login.toLowerCase();
		const authors = Object.entries(settings.roles)
			.filter(
				([other, entry]) => entry.kind !== "review" && same(logins.get(other)),
			)
			.map(([other]) => other);
		if (authors.length > 0) {
			differences.push(
				`${name} acts as the same login as ${authors.join(" and ")}. GitHub refuses a review by a pull request's author, so a review role needs a login of its own.`,
			);
		}
		if (setupLogin === null) {
			differences.push(
				`the login of the setup could not be read, so the login of ${name} was not compared with it`,
			);
		} else if (same(setupLogin)) {
			differences.push(
				`${name} acts as the gh login that runs the setup. Agents open pull requests with a person's gh login, and GitHub refuses a review by a pull request's author, so a review role needs a login of its own.`,
			);
		}
	}
	return differences;
}
