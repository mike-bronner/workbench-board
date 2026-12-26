import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { parseSettings } from "../src/settings/load.js";
import { buildProposal, mapColumns } from "../src/settings/propose.js";
import {
	logicalStates,
	loginDifferences,
	teamDifferences,
} from "../src/settings/team.js";

const proposed = () =>
	buildProposal({
		owner: "acme",
		ownerType: "organization",
		boards: [{ project: 4, columns: ["Todo", "Done"], repos: ["acme/api"] }],
		identities: "tokens",
	}).proposal;

const settingsOf = (proposal: unknown) => parseSettings(stringify(proposal));

const differencesOf = (proposal: ReturnType<typeof proposed>) => {
	const settings = settingsOf(proposal);
	return teamDifferences(settings, settings.boards[0]?.statuses ?? {});
};

describe("teamDifferences", () => {
	it("knows the eight states the proposal maps, in its order", () => {
		expect(Object.keys(mapColumns([]).statuses)).toEqual(logicalStates);
	});

	it("finds nothing to name in the proposal's own settings", () => {
		expect(differencesOf(proposed())).toEqual([]);
	});

	it("allows other roles, other moves and other states", () => {
		const proposal = proposed();
		const roles = proposal.roles as Record<string, Record<string, unknown>>;
		roles.mycroft = {
			kind: "triage",
			identity: "build-token",
			transitions: [{ from: "triage", to: "done" }],
		};
		const watson = roles.watson;
		if (watson === undefined) throw new Error("no watson");
		(watson.transitions as unknown[]).push({
			from: "development",
			to: "done",
		});
		const [board] = proposal.boards;
		if (board === undefined) throw new Error("no board");
		board.statuses = { ...board.statuses, icebox: "Icebox" };

		expect(differencesOf(proposal)).toEqual([]);
	});

	it("names a missing state, a missing role, a wrong kind, a wrong lane and a missing move", () => {
		const proposal = proposed();
		const roles = proposal.roles as Record<string, Record<string, unknown>>;
		delete roles.lestrade;
		const holmes = roles.holmes;
		if (holmes === undefined) throw new Error("no holmes");
		holmes.kind = "build";
		holmes.transitions = [{ from: "review", to: "approved" }];
		const watson = roles.watson;
		if (watson === undefined) throw new Error("no watson");
		watson.lane = ["ready", "development", "approved"];
		const [board] = proposal.boards;
		if (board === undefined) throw new Error("no board");
		const { backlog: _backlog, ...statuses } = board.statuses;
		board.statuses = statuses;
		watson.transitions = (
			watson.transitions as { from: string; to: string }[]
		).filter(({ from, to }) => from !== "development" || to !== "triage");

		expect(differencesOf(proposal)).toEqual([
			'the board maps no Status column to the state "backlog"',
			"the settings have no role lestrade",
			"the lane of watson is ready, development, approved, and the team needs ready, development",
			"watson cannot move from development to triage, which the team needs",
			"the role holmes has the kind build, and the team needs review",
			"holmes cannot move from review to development, which the team needs",
			"holmes cannot move from review to escalated, which the team needs",
		]);
	});

	const withWatson = (change: (watson: Record<string, unknown>) => void) => {
		const proposal = proposed();
		const watson = (proposal.roles as Record<string, Record<string, unknown>>)
			.watson;
		if (watson === undefined) throw new Error("no watson");
		change(watson);
		return differencesOf(proposal);
	};

	it("names a lane of the same length with other states", () => {
		expect(
			withWatson((watson) => {
				watson.lane = ["ready", "review"];
			}),
		).toEqual([
			"the lane of watson is ready, review, and the team needs ready, development",
		]);
	});

	it("accepts a lane with the same states in another order", () => {
		expect(
			withWatson((watson) => {
				watson.lane = ["development", "ready"];
			}),
		).toEqual([]);
	});

	it("names a move to a state the role makes from one state but not from another", () => {
		expect(
			withWatson((watson) => {
				watson.transitions = (
					watson.transitions as { from: string; to: string }[]
				).filter(({ from, to }) => from !== "ready" || to !== "escalated");
			}),
		).toEqual([
			"watson cannot move from ready to escalated, which the team needs",
		]);
	});

	it("reads a lane left out as the states the role's moves start from", () => {
		const proposal = proposed();
		const roles = proposal.roles as Record<string, Record<string, unknown>>;
		const holmes = roles.holmes;
		if (holmes === undefined) throw new Error("no holmes");
		holmes.transitions = [
			...(holmes.transitions as unknown[]),
			{ from: "approved", to: "review" },
		];

		expect(differencesOf(proposal)).toEqual([
			"the lane of holmes is review, approved, and the team needs review",
		]);
	});
});

describe("loginDifferences", () => {
	const settings = settingsOf(proposed());

	it("finds nothing when the review role acts as a login of its own", () => {
		expect(
			loginDifferences(
				settings,
				new Map([
					["lestrade", "jdoe"],
					["watson", "jdoe"],
					["holmes", "reviewer"],
				]),
				"jdoe",
			),
		).toEqual([]);
	});

	it("compares logins in any letter case", () => {
		expect(
			loginDifferences(
				settings,
				new Map([
					["lestrade", "jdoe"],
					["watson", "other"],
					["holmes", "JDoe"],
				]),
				"someone",
			),
		).toEqual([
			"holmes acts as the same login as lestrade. GitHub refuses a review by a pull request's author, so a review role needs a login of its own.",
		]);
	});

	it("compares nothing for a review role that does not resolve", () => {
		expect(
			loginDifferences(
				settings,
				new Map([
					["watson", "jdoe"],
					["holmes", null],
				]),
				null,
			),
		).toEqual([]);
	});

	it("says when the setup login is not known, and stays quiet when it was not read", () => {
		const logins = new Map([["holmes", "reviewer"]]);

		expect(loginDifferences(settings, logins, null)).toEqual([
			"the login of the setup could not be read, so the login of holmes was not compared with it",
		]);
		expect(loginDifferences(settings, logins, undefined)).toEqual([]);
	});

	it("handles a role named like an object property", () => {
		const proposal = proposed();
		Object.defineProperty(proposal.roles, "constructor", {
			enumerable: true,
			value: {
				kind: "build",
				identity: "build-token",
				transitions: [{ from: "ready", to: "development" }],
			},
		});
		const settings = settingsOf(proposal);
		expect(Object.hasOwn(settings.roles, "constructor")).toBe(true);

		expect(
			loginDifferences(settings, new Map([["holmes", "reviewer"]]), "jdoe"),
		).toEqual([]);
	});
});
