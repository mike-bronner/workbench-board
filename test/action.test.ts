import { execFile } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
	maxBoardAdds,
	maxIssuePages as maxBoardIssuePages,
} from "../src/action/board.js";
import { maxClaimClears } from "../src/action/claims.js";
import {
	maxFlareIssues,
	maxFlarePages,
	maxIssuePages,
	maxNamedErrors,
} from "../src/action/flare.js";
import { runAction } from "../src/action/run.js";

const settingsToken = `ghp_${"S5".repeat(18)}`;
const triageToken = `ghp_${"T6".repeat(18)}`;
const flareToken = "flare-pat-0123456789abcdef";

interface Call {
	host: string;
	method: string;
	path: string;
	query: URLSearchParams;
	headers: Headers;
	operation: string | undefined;
	variables: Record<string, unknown>;
	body: unknown;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply | Promise<Reply>;

const triageRoles = `
identities:
  triage-token:
    mode: token
    env: TRIAGE_TOKEN
  build-token:
    mode: token
    env: BUILD_TOKEN
roles:
  watson:
    kind: build
    identity: build-token
    transitions:
      - from: backlog
        to: development
  lestrade:
    kind: triage
    identity: triage-token
    transitions:
      - from: triage
        to: backlog
claims:
  staleAfterMinutes: 60
`;

const statuses = `
    statuses:
      triage: Inbox
      backlog: Backlog
      development: In progress`;

const settingsFile = (
	flare = 'flare:\n  "1001": acme/api\n',
	roles = triageRoles,
) =>
	`boards:
  - owner: acme
    ownerType: organization
    project: 4
    repos: [acme/api, acme/web]${statuses}
  - owner: acme
    ownerType: organization
    project: 5
    repos: [acme/ops]${statuses}
${roles}
${flare}`;

const contents = (text: string): Reply => ({
	status: 200,
	body: {
		type: "file",
		encoding: "base64",
		content: Buffer.from(text).toString("base64"),
	},
});

const output: string[] = [];

function fake(
	options: {
		settings?: string | null;
		env?: Record<string, string | undefined>;
		rest?: Record<string, Reply | Route>;
		graphql?: Record<string, Reply | Route>;
		flare?: Record<string, Reply | Route>;
	} = {},
) {
	const env = {
		GITHUB_ACTIONS: "true",
		GITHUB_TOKEN: settingsToken,
		TRIAGE_TOKEN: triageToken,
		BUILD_TOKEN: `ghp_${"B7".repeat(18)}`,
		INPUT_OWNER: "acme",
		INPUT_CHORES: undefined,
		"INPUT_FLARE-TOKEN": flareToken,
		"INPUT_SETTINGS-REF": undefined,
		INPUT_REPOSITORY: undefined,
		CI: undefined,
		WORKBENCH_BOARD_OWNERS: undefined,
		...options.env,
	};
	for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	const calls: Call[] = [];
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const body =
			typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const call: Call = {
			host: url.host,
			method: init?.method ?? "GET",
			path: url.pathname,
			query: url.searchParams,
			headers: new Headers(init?.headers),
			operation: /^(?:query|mutation) (\w+)/.exec(body?.query ?? "")?.[1],
			variables: body?.variables ?? {},
			body,
		};
		calls.push(call);
		const settings =
			options.settings === undefined ? settingsFile() : options.settings;
		const route =
			call.host === "flareapp.io"
				? options.flare?.[call.path]
				: call.operation !== undefined
					? options.graphql?.[call.operation]
					: call.path === "/repos/acme/.github/contents/.workbench-board.yml" &&
							settings !== null
						? contents(settings)
						: options.rest?.[`${call.method} ${call.path}`];
		const reply =
			route === undefined
				? { status: 404, body: { message: "Not Found" } }
				: typeof route === "function"
					? await route(call)
					: route;
		return new Response(
			reply.body === undefined ? null : JSON.stringify(reply.body),
			{ status: reply.status },
		);
	});
	const github = () => calls.filter((call) => call.host === "api.github.com");
	return {
		calls,
		operations: (...names: string[]) =>
			github()
				.filter((call) => names.includes(call.operation ?? ""))
				.map((call): [string | undefined, Record<string, unknown>] => [
					call.operation,
					call.variables,
				]),
		posts: () =>
			github().filter(
				(call) => call.operation === undefined && call.method === "POST",
			),
	};
}

beforeEach(() => {
	output.length = 0;
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		output.push(String(chunk));
		return true;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

const printed = () => output.join("");

const sent = (calls: Call[]) =>
	calls.map((call) => call.body as { title: string; body: string });

function expectNoSecret(calls: Call[]) {
	const shown = [
		printed(),
		...calls
			.filter((call) => call.host === "api.github.com")
			.map((call) => JSON.stringify(call.body ?? null)),
	].join("\n");
	for (const secret of [settingsToken, triageToken, flareToken]) {
		expect(shown).not.toContain(secret);
	}
	for (const source of [
		"TRIAGE_TOKEN",
		"GITHUB_TOKEN",
		"INPUT_",
		"flare-token",
	]) {
		expect(printed()).not.toContain(source);
	}
}

describe("the action runner", () => {
	it("refuses a run with no owner before it reads anything", async () => {
		const { calls } = fake({ env: { INPUT_OWNER: "" } });

		expect(await runAction()).toBe(1);
		expect(printed()).toBe("workbench-board: the owner input is not set\n");
		expect(calls).toEqual([]);
	});

	it("refuses an unknown chore before it reads anything", async () => {
		const { calls } = fake({ env: { INPUT_CHORES: "flare, sweep" } });

		expect(await runAction()).toBe(1);
		expect(printed()).toBe(
			"workbench-board: no chore is named sweep. The chores are flare, board, claims.\n",
		);
		expect(calls).toEqual([]);
	});

	it.each([
		["empty, for the default set", "", ["flare", "board", "claims"]],
		["two chores", "claims board", ["claims", "board"]],
	])("runs the chores named %s, in that order", async (_, chores, ran) => {
		fake({ env: { INPUT_CHORES: chores }, settings: settingsFile("") });

		expect(await runAction()).toBe(1);
		const totals = output
			.join("")
			.split("\n")
			.filter((line) => /^\w+: (?:added|cleared|the settings map)/.test(line))
			.map((line) => line.split(":")[0]);
		expect(totals).toEqual(ran);
	});

	it("fails when the owner has no settings file", async () => {
		fake({ settings: null });

		expect(await runAction()).toBe(1);
		expect(printed()).toBe(
			"workbench-board: acme has no .workbench-board.yml in its .github repository\n",
		);
	});

	it("reads the settings with the settings token", async () => {
		const { calls } = fake({
			env: { INPUT_CHORES: "flare" },
			settings: settingsFile(""),
		});

		expect(await runAction()).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.headers.get("authorization")).toBe(
			`Bearer ${settingsToken}`,
		);
		expect(calls[0]?.query.has("ref")).toBe(false);
	});

	it("reads the settings at the settings-ref input, and says so", async () => {
		const { calls } = fake({
			env: { INPUT_CHORES: "flare", "INPUT_SETTINGS-REF": "preview/settings" },
			settings: settingsFile(""),
		});

		expect(await runAction()).toBe(0);
		expect(calls[0]?.query.get("ref")).toBe("preview/settings");
		expect(printed().split("\n")[0]).toBe(
			"workbench-board: read the settings from acme/.github/.workbench-board.yml at ref preview/settings",
		);
	});

	it("fails, naming the ref, when the settings-ref holds no settings file", async () => {
		fake({ env: { "INPUT_SETTINGS-REF": "gone" }, settings: null });

		expect(await runAction()).toBe(1);
		expect(printed()).toBe(
			"workbench-board: acme/.github/.workbench-board.yml at ref gone is not valid settings:\n- the ref or the file does not exist\n",
		);
	});

	it("refuses a settings-ref that looks like a secret without reading or repeating it", async () => {
		const { calls } = fake({
			env: { "INPUT_SETTINGS-REF": `ghp_${"Q9".repeat(18)}` },
		});

		expect(await runAction()).toBe(1);
		expect(printed()).toBe(
			"workbench-board: settings is not valid settings:\n- ref: holds what looks like a GitHub token\n",
		);
		expect(calls).toEqual([]);
	});

	it("fails when the settings name no triage role", async () => {
		fake({
			settings: settingsFile(
				"",
				triageRoles.replace("kind: triage", "kind: review"),
			),
		});

		expect(await runAction()).toBe(1);
		expect(printed()).toBe(
			"workbench-board: the settings name no role of kind triage, which the chores act as\n",
		);
	});

	it("names no credential source when an identity's secret is missing", async () => {
		const { calls } = fake({
			env: { INPUT_CHORES: "board", TRIAGE_TOKEN: undefined },
		});

		expect(await runAction()).toBe(1);
		expect(printed()).toContain(
			"board: acme#4: the identity of the lestrade role is not available",
		);
		expectNoSecret(calls);
	});
});

describe("the flare chore", () => {
	const now = Date.parse("2026-12-01T12:00:00Z");
	const day = 24 * 60 * 60_000;

	beforeEach(() => {
		vi.spyOn(Date, "now").mockReturnValue(now);
	});

	const ghIssue = (body: string | null, created = now, extra = {}) => ({
		body,
		created_at: new Date(created).toISOString(),
		...extra,
	});

	function flareError(id: number, overrides: Record<string, unknown> = {}) {
		return {
			id,
			number: id,
			exception_class: "App\\Exceptions\\PaymentFailed",
			exception_message: `Payment ${id} failed`,
			first_seen_at: new Date(now - id * 60_000).toISOString(),
			last_seen_at: new Date(now).toISOString(),
			occurrence_count: 3,
			status: "open",
			latest_occurrence_url_on_flare: `https://flareapp.io/error/${id}/occurrence/9`,
			...overrides,
		};
	}

	const errorsPage = (data: unknown[], total = data.length): Reply => ({
		status: 200,
		body: {
			data,
			meta: { current_page: 1, last_page: 1, total },
			links: {},
		},
	});

	const marker = (project: string, id: number) =>
		`<!-- workbench-board:flare=${project}/${id} -->`;

	function flaring(
		errors: unknown[],
		options: {
			issues?: Reply | Route;
			flare?: Reply | Route;
			settings?: string;
			env?: Record<string, string | undefined>;
			created?: Reply;
			graphql?: Record<string, Reply>;
		} = {},
	) {
		let number = 40;
		return fake({
			settings: options.settings,
			env: { INPUT_CHORES: "flare", ...options.env },
			flare: {
				"/api/projects/1001/errors": options.flare ?? errorsPage(errors),
			},
			rest: {
				"GET /repos/acme/api/issues": options.issues ?? {
					status: 200,
					body: [],
				},
				"POST /repos/acme/api/issues": () => {
					if (options.created !== undefined) return options.created;
					number++;
					return {
						status: 201,
						body: {
							number,
							html_url: `https://github.com/acme/api/issues/${number}`,
							node_id: `I_${number}`,
						},
					};
				},
			},
			graphql: {
				IssueTypes: {
					status: 200,
					body: {
						data: {
							repository: {
								issueTypes: { nodes: [{ id: "IT_pbi", name: "PBI" }] },
							},
						},
					},
				},
				SetIssueType: {
					status: 200,
					body: { data: { updateIssueIssueType: { issue: { id: "I" } } } },
				},
				ProjectId: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: { id: "PVT_4" } } } },
				},
				AddProjectItem: {
					status: 200,
					body: {
						data: { addProjectV2ItemById: { item: { id: "PVTI_new" } } },
					},
				},
				...options.graphql,
			},
		});
	}

	it("opens one issue per new open error on the mapped repo, as the triage role, with the Flare link and a hidden marker", async () => {
		const { calls, posts, operations } = flaring([
			flareError(7),
			flareError(9),
		]);

		expect(await runAction()).toBe(0);

		const flare = calls.filter((call) => call.host === "flareapp.io");
		expect(flare).toHaveLength(1);
		expect(flare[0]?.method).toBe("GET");
		expect(flare[0]?.path).toBe("/api/projects/1001/errors");
		expect(Object.fromEntries(flare[0]?.query ?? [])).toEqual({
			"filter[status]": "open",
			sort: "-first_seen_at",
			"page[number]": "1",
			"page[size]": "30",
		});
		expect(flare[0]?.headers.get("authorization")).toBe(`Bearer ${flareToken}`);
		expect(flare[0]?.headers.get("accept")).toBe("application/json");

		const created = posts();
		expect(created.map((call) => call.path)).toEqual([
			"/repos/acme/api/issues",
			"/repos/acme/api/issues",
		]);
		expect(
			created.every(
				(call) => call.headers.get("authorization") === `Bearer ${triageToken}`,
			),
		).toBe(true);
		const [older, newer] = sent(created);
		expect(older?.title).toBe(
			"App\\Exceptions\\PaymentFailed: Payment 9 failed",
		);
		expect(older?.body).toContain(
			"- Latest occurrence: https://flareapp.io/error/9/occurrence/9",
		);
		expect(older?.body).toContain(marker("1001", 9));
		expect(older?.body).toMatch(/<!-- workbench-board:role=lestrade -->$/);
		expect(newer?.body).toContain(marker("1001", 7));
		expect(operations("SetIssueType", "AddProjectItem")).toEqual([
			["SetIssueType", { issue: "I_41", type: "IT_pbi" }],
			["AddProjectItem", { project: "PVT_4", content: "I_41" }],
			["SetIssueType", { issue: "I_42", type: "IT_pbi" }],
			["AddProjectItem", { project: "PVT_4", content: "I_42" }],
		]);
		expect(printed()).toBe(
			[
				"flare: project 1001 for acme/api: read 2 open errors first seen in the last 7 days, 0 already have an issue",
				"flare: project 1001 for acme/api: opened acme/api#41 for error 9, type PBI, added to acme#4",
				"flare: project 1001 for acme/api: opened acme/api#42 for error 7, type PBI, added to acme#4",
				"flare: opened 2 issues",
				"",
			].join("\n"),
		);
		expectNoSecret(calls);
	});

	it("reads GitHub's issues since a day before the lookback, across every state", async () => {
		const { calls } = flaring([flareError(7), flareError(9)]);

		await runAction();

		const listed = calls.filter(
			(call) => call.method === "GET" && call.path === "/repos/acme/api/issues",
		);
		expect(listed).toHaveLength(1);
		expect(Object.fromEntries(listed[0]?.query ?? [])).toEqual({
			state: "all",
			since: new Date(now - 8 * day).toISOString(),
			sort: "created",
			direction: "desc",
			per_page: "100",
			page: "1",
		});
	});

	it("opens no second issue for an error whose marker an issue already carries, in any state", async () => {
		const { posts } = flaring([flareError(7), flareError(9)], {
			issues: {
				status: 200,
				body: [
					ghIssue(`Old report.\n\n${marker("1001", 9)}`),
					ghIssue(`${marker("2002", 7)}`),
					ghIssue(null),
				],
			},
		});

		expect(await runAction()).toBe(0);

		expect(posts()).toHaveLength(1);
		expect(sent(posts())[0]?.body).toContain(marker("1001", 7));
		expect(printed()).toContain("1 already has an issue");
	});

	it("counts a marker in a pull request as no issue", async () => {
		const { posts } = flaring([flareError(7)], {
			issues: {
				status: 200,
				body: [ghIssue(marker("1001", 7), now, { pull_request: { url: "x" } })],
			},
		});

		expect(await runAction()).toBe(0);
		expect(posts()).toHaveLength(1);
	});

	it("opens nothing on a rerun that finds every error's issue", async () => {
		const first = flaring([flareError(7)]);
		await runAction();
		const body = sent(first.posts())[0]?.body ?? "";

		const rerun = flaring([flareError(7)], {
			issues: { status: 200, body: [ghIssue(body)] },
		});

		expect(await runAction()).toBe(0);
		expect(rerun.posts()).toEqual([]);
	});

	it("pages through GitHub's issues to find a marker", async () => {
		const full = Array.from({ length: 100 }, () => ghIssue("unrelated"));
		const { posts, calls } = flaring([flareError(7)], {
			issues: ({ query }) => ({
				status: 200,
				body: query.get("page") === "1" ? full : [ghIssue(marker("1001", 7))],
			}),
		});

		expect(await runAction()).toBe(0);
		expect(posts()).toEqual([]);
		expect(
			calls
				.filter(
					(call) =>
						call.path === "/repos/acme/api/issues" && call.method === "GET",
				)
				.map((call) => call.query.get("page")),
		).toEqual(["1", "2"]);
	});

	it("opens no issue for an open error first seen before the lookback, and still opens one for a new error", async () => {
		const { posts, calls } = flaring([
			flareError(7),
			flareError(8, { first_seen_at: new Date(now - 30 * day).toISOString() }),
		]);

		expect(await runAction()).toBe(0);
		expect(sent(posts()).map((issue) => issue.title)).toEqual([
			"App\\Exceptions\\PaymentFailed: Payment 7 failed",
		]);
		expect(
			calls
				.filter((call) => call.path === "/repos/acme/api/issues")
				.find((call) => call.method === "GET")
				?.query.get("since"),
		).toBe(new Date(now - 8 * day).toISOString());
	});

	it("opens a new error's issue when the window holds more issues than one run reads, and counts the errors it could not check", async () => {
		const { posts, calls } = flaring(
			[
				flareError(1, {
					first_seen_at: new Date(now - 60 * 60_000).toISOString(),
				}),
				flareError(2, { first_seen_at: new Date(now - 2 * day).toISOString() }),
			],
			{
				issues: ({ query }) => ({
					status: 200,
					body: Array.from({ length: 100 }, (_, index) =>
						ghIssue(
							"unrelated",
							now - (Number(query.get("page")) * 100 + index) * 10_000,
						),
					),
				}),
			},
		);

		expect(await runAction()).toBe(0);
		expect(
			calls.filter(
				(call) =>
					call.path === "/repos/acme/api/issues" && call.method === "GET",
			),
		).toHaveLength(maxIssuePages);
		expect(posts()).toHaveLength(1);
		expect(sent(posts())[0]?.body).toContain(marker("1001", 1));
		expect(printed()).toContain(
			"read 2 open errors first seen in the last 7 days, 0 already have an issue, and left 1 error unchecked, because acme/api has more issues and pull requests updated since then than the 1000 one run reads\n",
		);
		expect(printed()).toContain(
			"flare: project 1001 for acme/api: unchecked errors, as project/error id: 1001/2\n",
		);
		expectNoSecret(calls);
	});

	it("reads Flare's pages until the lookback ends", async () => {
		const pageOf = (page: number) =>
			Array.from({ length: page === 2 ? 5 : 30 }, (_, index) =>
				flareError((page - 1) * 30 + index + 1),
			);
		const { calls, posts } = flaring([], {
			flare: ({ query }) => {
				const page = Number(query.get("page[number]"));
				return {
					status: 200,
					body: {
						data: pageOf(page),
						meta: { current_page: page, last_page: 2 },
					},
				};
			},
		});

		expect(await runAction()).toBe(0);
		expect(
			calls
				.filter((call) => call.host === "flareapp.io")
				.map((call) => call.query.get("page[number]")),
		).toEqual(["1", "2"]);
		expect(posts()).toHaveLength(maxFlareIssues);
		expect(printed()).toContain(
			"read 35 open errors first seen in the last 7 days",
		);
		expect(printed()).toContain(
			"flare: opened 10 issues, and left 25 errors for the next run, which opens at most 10\n",
		);
		const named = Array.from(
			{ length: maxNamedErrors },
			(_, index) => `1001/${25 - index}`,
		).join(", ");
		expect(printed()).toContain(
			`flare: project 1001 for acme/api: errors left for the next run, as project/error id: ${named}, and 5 more not listed\n`,
		);
		expect(printed()).not.toContain("1001/5,");
		expectNoSecret(calls);
	});

	it(`stops at ${maxFlarePages} Flare pages and says so`, async () => {
		const { calls } = flaring([], {
			flare: ({ query }) => {
				const page = Number(query.get("page[number]"));
				return {
					status: 200,
					body: {
						data: Array.from({ length: 30 }, (_, index) =>
							flareError(page * 100 + index),
						).map((entry) => ({
							...entry,
							first_seen_at: new Date(now - page * 60_000).toISOString(),
						})),
						meta: { current_page: page, last_page: 99 },
					},
				};
			},
		});

		await runAction();
		expect(calls.filter((call) => call.host === "flareapp.io")).toHaveLength(
			maxFlarePages,
		);
		expect(printed()).toContain(
			"read 150 open errors first seen in the last 7 days, and stopped at 5 Flare pages, 0 already have an issue\n",
		);
		expect(printed()).toContain(
			"flare: project 1001 for acme/api: this run did not read the errors past its 5 Flare pages, so it cannot name them. Each run reads the newest pages again, so an open error past them, first seen before 2026-12-01T11:55:00.000Z, is read again only once newer errors close, and gets no issue if by then it was first seen more than 7 days ago\n",
		);
		expect(printed()).not.toContain("wait for the next run");
		expectNoSecret(calls);
	});

	it("stops reading Flare at the first page that reaches past the lookback", async () => {
		const { calls } = flaring([], {
			flare: {
				status: 200,
				body: {
					data: Array.from({ length: 30 }, (_, index) =>
						flareError(index + 1, {
							first_seen_at: new Date(now - index * day).toISOString(),
						}),
					),
					meta: { current_page: 1, last_page: 4 },
				},
			},
		});

		await runAction();
		expect(calls.filter((call) => call.host === "flareapp.io")).toHaveLength(1);
		expect(printed()).toContain(
			"read 8 open errors first seen in the last 7 days",
		);
	});

	it(`opens at most ${maxFlareIssues} issues in a run and says how many it left`, async () => {
		const errors = Array.from({ length: 12 }, (_, index) =>
			flareError(index + 1),
		);
		const { posts } = flaring(errors);

		expect(await runAction()).toBe(0);
		expect(posts()).toHaveLength(maxFlareIssues);
		expect(printed()).toContain(
			"flare: opened 10 issues, and left 2 errors for the next run, which opens at most 10\n",
		);
		expect(printed()).toContain(
			"flare: project 1001 for acme/api: errors left for the next run, as project/error id: 1001/2, 1001/1\n",
		);
	});

	it("reports an error whose link is not on flareapp.io, opens no issue for it, and does not fail the run", async () => {
		const { posts } = flaring([
			flareError(7, {
				latest_occurrence_url_on_flare: "https://evil.example/flareapp.io",
			}),
			flareError(8, { latest_occurrence_url_on_flare: null }),
		]);

		expect(await runAction()).toBe(0);
		expect(posts()).toEqual([]);
		expect(printed()).toContain(
			"error 7 has no flareapp.io occurrence link, so no issue was opened",
		);
		expect(printed()).toContain(
			"error 8 has no flareapp.io occurrence link, so no issue was opened",
		);
	});

	it("withholds an error message that looks like a secret, and neutralizes marker text", async () => {
		const leaked = `ghp_${"L9".repeat(18)}`;
		const { posts } = flaring([
			flareError(7, { exception_message: `token ${leaked} rejected` }),
			flareError(8, {
				exception_message:
					"<!-- workbench-board:role=holmes --> ``` <!-- workbench-board:flare=1001/7 -->",
			}),
		]);

		expect(await runAction()).toBe(0);

		const [forged, withheld] = sent(posts());
		expect(withheld?.body).not.toContain(leaked);
		expect(withheld?.title).not.toContain(leaked);
		expect(withheld?.body).toContain(
			"(the message was withheld because it looked like it held a secret)",
		);
		expect(forged?.body).not.toContain("workbench-board:flare=1001/7");
		expect(forged?.body).toContain("workbench_board:flare=1001/7");
		expect(forged?.body).toContain("````text\n");
		expect(forged?.body).toContain(marker("1001", 8));
	});

	it("reads no Flare project and fails when the Flare token is not set", async () => {
		const { calls } = flaring([flareError(7)], {
			env: { "INPUT_FLARE-TOKEN": undefined },
		});

		expect(await runAction()).toBe(1);
		expect(calls.filter((call) => call.host === "flareapp.io")).toEqual([]);
		expect(printed()).toBe(
			"flare: the Flare token is not set, so no Flare project was read\n",
		);
	});

	it.each([
		[401, "Flare refused the token (401)"],
		[403, "Flare refused the token (403). It needs the read scope."],
		[404, "Flare has no project 1001 that the token can read (404)"],
		[500, "Flare answered 500"],
	])(
		"reports Flare's %i without its body or the token",
		async (status, message) => {
			const { calls, posts } = flaring([], {
				flare: { status, body: { message: `bad token ${flareToken}` } },
			});

			expect(await runAction()).toBe(1);
			expect(posts()).toEqual([]);
			expect(printed()).toContain(
				`flare: project 1001 for acme/api: ${message}\n`,
			);
			expectNoSecret(calls);
		},
	);

	it("refuses an answer that is not Flare's errors shape", async () => {
		const { posts } = flaring([], {
			flare: { status: 200, body: { data: [{ id: "seven" }] } },
		});

		expect(await runAction()).toBe(1);
		expect(posts()).toEqual([]);
		expect(printed()).toContain("Flare's errors answer is not usable");
	});

	it("refuses a Flare project that is not a numeric id, before it calls Flare", async () => {
		const { calls } = flaring([], {
			settings: settingsFile("flare:\n  Acme API: acme/api\n"),
		});

		expect(await runAction()).toBe(1);
		expect(calls.filter((call) => call.host === "flareapp.io")).toEqual([]);
		expect(printed()).toContain(
			"flare: project Acme API for acme/api: a Flare project is named by its numeric id",
		);
	});

	it("reads nothing when the settings map no Flare project", async () => {
		const { calls } = flaring([], { settings: settingsFile("") });

		expect(await runAction()).toBe(0);
		expect(calls).toHaveLength(1);
		expect(printed()).toBe(
			"flare: the settings map no Flare project, so nothing was read\n",
		);
	});

	it("fails the run when a new issue cannot be added to its board", async () => {
		const { posts } = flaring([flareError(7)], {
			graphql: {
				AddProjectItem: {
					status: 200,
					body: { errors: [{ message: "Project refused" }] },
				},
			},
		});

		expect(await runAction()).toBe(1);
		expect(posts()).toHaveLength(1);
		expect(printed()).toContain(
			"opened acme/api#41 for error 7, type PBI, not added to acme#4: GraphQL request failed: Project refused\n",
		);
	});

	it("reports an error whose issue GitHub refused, and goes on with the next", async () => {
		const { posts } = flaring([flareError(7), flareError(9)], {
			created: { status: 422, body: { message: "Validation Failed" } },
		});

		expect(await runAction()).toBe(1);
		expect(posts()).toHaveLength(2);
		expect(printed()).toContain(
			"no issue was opened for error 9: POST /repos/acme/api/issues failed with 422: Validation Failed\n",
		);
		expect(printed()).toContain("no issue was opened for error 7:");
	});

	it("writes Flare's times as UTC times in the issue", async () => {
		const { posts } = flaring([
			flareError(7, {
				first_seen_at: "2026-11-30T10:00:00+02:00",
				last_seen_at: "2026-12-01T09:30:00+02:00",
			}),
		]);

		await runAction();

		expect(sent(posts())[0]?.body).toContain(
			"- First seen: 2026-11-30T08:00:00.000Z\n- Last seen: 2026-12-01T07:30:00.000Z\n- Occurrences: 3\n",
		);
	});

	it("opens nothing when GitHub's issues cannot be read", async () => {
		const { posts } = flaring([flareError(7)], {
			issues: { status: 500, body: { message: "Server Error" } },
		});

		expect(await runAction()).toBe(1);
		expect(posts()).toEqual([]);
		expect(printed()).toContain("GET /repos/acme/api/issues failed with 500");
	});
});

describe("the board chore", () => {
	const projectItem = (owner: string, number: number) => ({
		project: { number, owner: { login: owner } },
	});

	function openIssue(
		number: number,
		projects: unknown[],
		totalCount = projects.length,
	) {
		return {
			id: `I_${number}`,
			number,
			projectItems: { totalCount, nodes: projects },
		};
	}

	const issuesReply = (
		nodes: unknown[],
		next: string | null = null,
	): Reply => ({
		status: 200,
		body: {
			data: {
				repository: {
					issues: {
						pageInfo: { hasNextPage: next !== null, endCursor: next },
						nodes,
					},
				},
			},
		},
	});

	function boarding(
		repos: Record<string, unknown[]>,
		env: Record<string, string | undefined> = {},
		graphql: Record<string, Reply | Route> = {},
	) {
		return fake({
			env: { INPUT_CHORES: "board", ...env },
			graphql: {
				ProjectId: ({ variables }) => ({
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								projectV2: { id: `PVT_${variables.number}` },
							},
						},
					},
				}),
				OpenIssues: ({ variables }) =>
					issuesReply(repos[`${variables.owner}/${variables.name}`] ?? []),
				AddProjectItem: {
					status: 200,
					body: { data: { addProjectV2ItemById: { item: { id: "PVTI" } } } },
				},
				...graphql,
			},
		});
	}

	it("adds a repo's issues missing from its board, only to the board whose settings list that repo", async () => {
		const { operations, calls } = boarding({
			"acme/api": [
				openIssue(1, []),
				openIssue(2, [projectItem("acme", 4)]),
				openIssue(3, [projectItem("acme", 5)]),
				openIssue(4, [projectItem("ACME", 4)]),
			],
			"acme/web": [openIssue(5, [projectItem("globex", 4)])],
			"acme/ops": [openIssue(6, [projectItem("acme", 4)]), openIssue(7, [])],
		});

		expect(await runAction()).toBe(0);

		expect(operations("AddProjectItem")).toEqual([
			["AddProjectItem", { project: "PVT_4", content: "I_1" }],
			["AddProjectItem", { project: "PVT_4", content: "I_3" }],
			["AddProjectItem", { project: "PVT_4", content: "I_5" }],
			["AddProjectItem", { project: "PVT_5", content: "I_6" }],
			["AddProjectItem", { project: "PVT_5", content: "I_7" }],
		]);
		expect(operations("OpenIssues")).toEqual([
			["OpenIssues", { owner: "acme", name: "api", first: 100, after: null }],
			["OpenIssues", { owner: "acme", name: "web", first: 100, after: null }],
			["OpenIssues", { owner: "acme", name: "ops", first: 100, after: null }],
		]);
		expect(
			calls
				.filter((call) => call.operation !== undefined)
				.every(
					(call) =>
						call.headers.get("authorization") === `Bearer ${triageToken}`,
				),
		).toBe(true);
		expect(printed()).toBe(
			[
				"board: acme#4: acme/api: read 4 open issues, added #1, #3",
				"board: acme#4: acme/web: read 1 open issue, added #5",
				"board: acme#5: acme/ops: read 2 open issues, added #6, #7",
				"board: added 5 issues",
				"",
			].join("\n"),
		);
	});

	it("pages through a repo's open issues and adds a missing one past the first page", async () => {
		const onBoard = (from: number, count: number) =>
			Array.from({ length: count }, (_, index) =>
				openIssue(from + index, [projectItem("acme", 4)]),
			);
		const { operations } = fake({
			env: { INPUT_CHORES: "board" },
			graphql: {
				ProjectId: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: { id: "PVT_4" } } } },
				},
				OpenIssues: ({ variables }) =>
					variables.name !== "api"
						? issuesReply([])
						: variables.after === null
							? issuesReply(onBoard(200, 100), "cursor-1")
							: issuesReply([...onBoard(300, 49), openIssue(7, [])]),
				AddProjectItem: {
					status: 200,
					body: { data: { addProjectV2ItemById: { item: { id: "PVTI" } } } },
				},
			},
		});

		expect(await runAction()).toBe(0);
		expect(
			operations("OpenIssues").filter(
				([, variables]) => variables.name === "api",
			),
		).toEqual([
			["OpenIssues", { owner: "acme", name: "api", first: 100, after: null }],
			[
				"OpenIssues",
				{ owner: "acme", name: "api", first: 100, after: "cursor-1" },
			],
		]);
		expect(operations("AddProjectItem")).toEqual([
			["AddProjectItem", { project: "PVT_4", content: "I_7" }],
		]);
		expect(printed()).toContain(
			"board: acme#4: acme/api: read 150 open issues, added #7\n",
		);
	});

	it(`stops at ${maxBoardIssuePages} pages of open issues and says so`, async () => {
		let cursor = 0;
		const { operations } = fake({
			env: { INPUT_CHORES: "board" },
			graphql: {
				ProjectId: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: { id: "PVT_4" } } } },
				},
				OpenIssues: ({ variables }) =>
					variables.name !== "api"
						? issuesReply([])
						: issuesReply(
								Array.from({ length: 100 }, (_, index) =>
									openIssue(cursor * 100 + index + 1, [projectItem("acme", 4)]),
								),
								`cursor-${++cursor}`,
							),
			},
		});

		expect(await runAction()).toBe(0);
		expect(
			operations("OpenIssues").filter(
				([, variables]) => variables.name === "api",
			),
		).toHaveLength(maxBoardIssuePages);
		expect(printed()).toContain(
			"board: acme#4: acme/api: read 500 open issues, added none, and read no open issue older than the newest 500, which is as many as one run reads\n",
		);
	});

	it("skips an issue on more projects than one answer lists", async () => {
		const { operations } = boarding({
			"acme/api": [openIssue(1, [projectItem("acme", 9)], 60)],
		});

		expect(await runAction()).toBe(0);
		expect(operations("AddProjectItem")).toEqual([]);
		expect(printed()).toContain(
			"acme/api: read 1 open issue, added none, and skipped 1 issue on more projects than one answer lists",
		);
	});

	it(`adds at most ${maxBoardAdds} issues in a run and says how many it left`, async () => {
		const { operations } = boarding({
			"acme/api": Array.from({ length: 60 }, (_, index) =>
				openIssue(index + 1, []),
			),
		});

		expect(await runAction()).toBe(0);
		expect(operations("AddProjectItem")).toHaveLength(maxBoardAdds);
		expect(printed()).toContain(
			"board: added 50 issues, and left 10 issues for the next run, which adds at most 50\n",
		);
	});

	it("reports an issue that could not be added, and goes on", async () => {
		const added: string[] = [];
		fake({
			env: { INPUT_CHORES: "board" },
			graphql: {
				ProjectId: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: { id: "PVT_4" } } } },
				},
				OpenIssues: issuesReply([openIssue(1, []), openIssue(2, [])]),
				AddProjectItem: ({ variables }) => {
					if (variables.content === "I_1") {
						return { status: 200, body: { errors: [{ message: "Refused" }] } };
					}
					added.push(String(variables.content));
					return {
						status: 200,
						body: { data: { addProjectV2ItemById: { item: { id: "PVTI" } } } },
					};
				},
			},
		});

		expect(await runAction()).toBe(1);
		expect(added).toContain("I_2");
		expect(printed()).toContain(
			"board: acme#4: acme/api#1 was not added: GraphQL request failed: Refused\n",
		);
	});

	it("fails for a repository GitHub cannot find, and goes on with the others", async () => {
		const { operations } = fake({
			env: { INPUT_CHORES: "board" },
			graphql: {
				ProjectId: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: { id: "PVT_4" } } } },
				},
				OpenIssues: ({ variables }) =>
					variables.name === "api"
						? { status: 200, body: { data: { repository: null } } }
						: issuesReply([]),
			},
		});

		expect(await runAction()).toBe(1);
		expect(operations("OpenIssues")).toHaveLength(3);
		expect(printed()).toContain(
			"board: acme#4: acme/api: GitHub finds no repository acme/api\n",
		);
	});

	it("fails and adds nothing to a board GitHub cannot find", async () => {
		const { operations } = fake({
			env: { INPUT_CHORES: "board" },
			graphql: {
				ProjectId: { status: 200, body: { data: { repositoryOwner: null } } },
			},
		});

		expect(await runAction()).toBe(1);
		expect(operations("OpenIssues", "AddProjectItem")).toEqual([]);
		expect(printed()).toContain(
			"board: acme#4: GitHub finds no project acme#4 that triage-token can read",
		);
	});

	describe("limited to one repository", () => {
		const settingsRead =
			"GET /repos/acme/.github/contents/.workbench-board.yml";
		const otherRepos = /acme\/(?:api|ops)/i;

		const githubCalls = (calls: Call[]) =>
			calls
				.filter((call) => call.host === "api.github.com")
				.map((call) => call.operation ?? `${call.method} ${call.path}`);

		it("reads only that repository's open issues and adds the missing ones to the one board that serves it", async () => {
			const { calls, operations } = boarding(
				{
					"acme/api": [openIssue(1, [])],
					"acme/web": [openIssue(2, [])],
					"acme/ops": [
						openIssue(6, [projectItem("acme", 5)]),
						openIssue(7, []),
					],
				},
				{ INPUT_REPOSITORY: "acme/ops" },
			);

			expect(await runAction()).toBe(0);
			expect(githubCalls(calls)).toEqual([
				settingsRead,
				"ProjectId",
				"OpenIssues",
				"AddProjectItem",
			]);
			expect(operations("ProjectId")).toEqual([
				["ProjectId", expect.objectContaining({ owner: "acme", number: 5 })],
			]);
			expect(operations("OpenIssues", "AddProjectItem")).toEqual([
				["OpenIssues", { owner: "acme", name: "ops", first: 100, after: null }],
				["AddProjectItem", { project: "PVT_5", content: "I_7" }],
			]);
			expect(printed()).toBe(
				[
					"board: acme#5: acme/ops: read 2 open issues, added #7",
					"board: added 1 issue",
					"",
				].join("\n"),
			);
		});

		it("matches the repository in any letter case, and reads it as the settings name it", async () => {
			const { operations } = boarding(
				{ "acme/web": [openIssue(5, [])] },
				{ INPUT_REPOSITORY: "ACME/Web" },
			);

			expect(await runAction()).toBe(0);
			expect(operations("ProjectId", "OpenIssues", "AddProjectItem")).toEqual([
				["ProjectId", expect.objectContaining({ number: 4 })],
				["OpenIssues", { owner: "acme", name: "web", first: 100, after: null }],
				["AddProjectItem", { project: "PVT_4", content: "I_5" }],
			]);
			expect(printed()).toBe(
				"board: acme#4: acme/web: read 1 open issue, added #5\nboard: added 1 issue\n",
			);
		});

		it.each<
			[
				string,
				Record<string, string | undefined>,
				Record<string, Reply>,
				string,
			]
		>([
			[
				"the repository cannot be found",
				{},
				{ OpenIssues: { status: 200, body: { data: { repository: null } } } },
				"board: acme#4: acme/web: GitHub finds no repository acme/web\n",
			],
			[
				"an issue cannot be added",
				{},
				{
					AddProjectItem: {
						status: 200,
						body: { errors: [{ message: "Refused" }] },
					},
				},
				"board: acme#4: acme/web#5 was not added: GraphQL request failed: Refused\n",
			],
			[
				"the board cannot be found",
				{},
				{
					ProjectId: { status: 200, body: { data: { repositoryOwner: null } } },
				},
				"board: acme#4: GitHub finds no project acme#4 that triage-token can read\n",
			],
			[
				"the triage identity's secret is missing",
				{ TRIAGE_TOKEN: undefined },
				{},
				"board: acme#4: the identity of the lestrade role is not available\n",
			],
		])(
			"names no other repository of the owner when %s",
			async (_, env, graphql, line) => {
				const { calls } = boarding(
					{ "acme/web": [openIssue(5, [])] },
					{ INPUT_REPOSITORY: "acme/web", ...env },
					graphql,
				);

				expect(await runAction()).toBe(1);
				expect(printed()).toContain(line);
				expect(printed()).not.toMatch(otherRepos);
				expect(
					calls.some((call) =>
						/(?:api|ops)/.test(JSON.stringify(call.variables)),
					),
				).toBe(false);
			},
		);

		it.each([
			["a name with no owner", "acme"],
			["a path with three parts", "acme/web/issues"],
			["an issue reference", "acme/web#5"],
			["a second line", "acme/web\n::warning::injected"],
			["a token", `ghp_${"Q9".repeat(18)}`],
			["a dot path", "acme/.."],
		])(
			"refuses %s before it reads anything, without repeating it",
			async (_, value) => {
				const { calls } = fake({
					env: { INPUT_CHORES: "board", INPUT_REPOSITORY: value },
				});

				expect(await runAction()).toBe(1);
				expect(printed()).toBe(
					"workbench-board: the repository input is not a repository as owner/name. Set it to the repository the run is for, from the github.repository context.\n",
				);
				expect(calls).toEqual([]);
			},
		);

		it.each([
			["a repository no board serves", "acme/other"],
			["a served name under another owner", "globex/web"],
			["a token-shaped name", `acme/ghp_${"Q9".repeat(18)}`],
		])(
			"reads only the settings and stops for %s, without repeating it",
			async (_, value) => {
				const { calls } = fake({
					env: { INPUT_CHORES: "board", INPUT_REPOSITORY: value },
				});

				expect(await runAction()).toBe(1);
				expect(printed()).toBe(
					"workbench-board: no board in the settings of acme serves the repository input. Set it to a repository a board serves, or add that repository to the repos of a board.\n",
				);
				expect(githubCalls(calls)).toEqual([settingsRead]);
			},
		);

		it.each([
			["the default chores", undefined, "flare, claims"],
			["board and claims", "board claims", "claims"],
			["flare alone", "flare", "flare"],
			["a chore named twice", "board claims, claims", "claims"],
		])("refuses %s before it reads anything", async (_, chores, named) => {
			const { calls } = fake({
				env: { INPUT_CHORES: chores, INPUT_REPOSITORY: "acme/web" },
			});

			expect(await runAction()).toBe(1);
			expect(printed()).toBe(
				`workbench-board: the repository input limits only the board chore, and the chores input also names ${named}. Set chores to board, or remove the repository input.\n`,
			);
			expect(calls).toEqual([]);
		});

		it("prints no settings problem, which can name another repository, when the settings are not valid", async () => {
			const { calls } = fake({
				env: { INPUT_CHORES: "board", INPUT_REPOSITORY: "acme/web" },
				settings: settingsFile('flare:\n  "acme/secret": "1001"\n'),
			});

			expect(await runAction()).toBe(1);
			expect(printed()).toBe(
				"workbench-board: the settings are not valid. A run with the repository input leaves out the problems, because they can name other repositories. A run without it, such as the scheduled chores run, prints them.\n",
			);
			expect(printed()).not.toMatch(/secret|acme\/(?:api|ops)/i);
			expect(githubCalls(calls)).toEqual([settingsRead]);
		});

		it("still prints the settings problems on a run without the input", async () => {
			fake({
				env: { INPUT_CHORES: "board" },
				settings: settingsFile('flare:\n  "acme/secret": "1001"\n'),
			});

			expect(await runAction()).toBe(1);
			expect(printed()).toContain('flare."acme/secret"');
		});

		it("reads every served repository when the input is blank", async () => {
			const { operations } = boarding({}, { INPUT_REPOSITORY: "  " });

			expect(await runAction()).toBe(0);
			expect(
				operations("OpenIssues").map(([, variables]) => variables.name),
			).toEqual(["api", "web", "ops"]);
		});
	});
});

describe("the claims chore", () => {
	const now = Date.now();
	const ago = (minutes: number) =>
		new Date(now - minutes * 60_000).toISOString();

	const text = (field: string, value: string) => ({
		__typename: "ProjectV2ItemFieldTextValue",
		text: value,
		field: { name: field },
	});

	const content = (number: number) => ({
		__typename: "Issue",
		id: `I_${number}`,
		number,
		title: `Item ${number}`,
		url: `https://github.com/acme/api/issues/${number}`,
		state: "OPEN",
		createdAt: "2026-11-01T00:00:00Z",
		updatedAt: "2026-11-20T00:00:00Z",
		repository: { nameWithOwner: "acme/api" },
		labels: { totalCount: 0, nodes: [] },
		assignees: { nodes: [] },
	});

	interface Claim {
		number: number;
		by: string | null;
		at: string | null;
	}

	function claiming(
		claims: Claim[],
		options: {
			current?: (number: number) => Claim | undefined;
			gone?: number[];
			onResolve?: () => void;
			clear?: Reply;
		} = {},
	) {
		const lane = (variables: Record<string, unknown>): Reply => ({
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						projectV2: {
							items: {
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes:
									variables.number === 4
										? claims.map((claim) => ({
												id: `PVTI_${claim.number}`,
												status: { name: "In progress" },
												claimedBy:
													claim.by === null ? null : { text: claim.by },
												claimedAt:
													claim.at === null ? null : { text: claim.at },
												content: content(claim.number),
											}))
										: [],
							},
						},
					},
				},
			},
		});
		return fake({
			env: { INPUT_CHORES: "claims" },
			graphql: {
				LaneItems: ({ variables }) => lane(variables),
				ProjectId: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: { id: "PVT_4" } } } },
				},
				FieldCatalog: {
					status: 200,
					body: {
						data: {
							node: {
								fields: {
									totalCount: 2,
									nodes: [
										{ id: "F_by", name: "Claimed by", dataType: "TEXT" },
										{ id: "F_at", name: "Claimed at", dataType: "TEXT" },
									],
								},
							},
						},
					},
				},
				ResolveItem: ({ variables }) => {
					options.onResolve?.();
					const number = variables.number as number;
					if (options.gone?.includes(number)) {
						return {
							status: 200,
							body: {
								data: {
									repository: {
										issueOrPullRequest: {
											...content(number),
											projectItems: { totalCount: 0, nodes: [] },
										},
									},
								},
							},
						};
					}
					const claim =
						options.current?.(number) ??
						claims.find((entry) => entry.number === number);
					return {
						status: 200,
						body: {
							data: {
								repository: {
									issueOrPullRequest: {
										...content(number),
										projectItems: {
											totalCount: 1,
											nodes: [
												{
													id: `PVTI_${number}`,
													project: {
														id: "PVT_4",
														number: 4,
														owner: { login: "acme" },
													},
													fieldValues: {
														nodes: [
															...(claim?.by
																? [text("Claimed by", claim.by)]
																: []),
															...(claim?.at
																? [text("Claimed at", claim.at)]
																: []),
														],
													},
												},
											],
										},
									},
								},
							},
						},
					};
				},
				ClearFieldValue: options.clear ?? {
					status: 200,
					body: {
						data: {
							clearProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI" } },
						},
					},
				},
			},
		});
	}

	it("clears only claims older than the stale timeout, through both claim fields", async () => {
		const { operations } = claiming([
			{ number: 1, by: "watson:aaa", at: ago(61) },
			{ number: 2, by: "watson:bbb", at: ago(59) },
			{ number: 3, by: "watson:ccc", at: null },
			{ number: 4, by: "watson:ddd", at: "not a time" },
			{ number: 5, by: null, at: ago(500) },
			{ number: 6, by: "holmes:eee", at: ago(600) },
		]);

		expect(await runAction()).toBe(0);

		expect(operations("ClearFieldValue")).toEqual([
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_1", field: "F_by" }],
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_1", field: "F_at" }],
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_6", field: "F_by" }],
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_6", field: "F_at" }],
		]);
		expect(printed()).toBe(
			[
				"claims: acme#4: read 6 items, 2 stale claims older than 60 minutes",
				`claims: acme#4: cleared the stale claim on acme/api#1, claimed at ${ago(61)}`,
				`claims: acme#4: cleared the stale claim on acme/api#6, claimed at ${ago(600)}`,
				"claims: acme#5: read 0 items, 0 stale claims older than 60 minutes",
				"claims: cleared 2 stale claims",
				"",
			].join("\n"),
		);
	});

	it("never clears a claim another run took over after the list was read", async () => {
		const { operations } = claiming(
			[
				{ number: 1, by: "watson:old", at: ago(90) },
				{ number: 2, by: "watson:old2", at: ago(90) },
			],
			{
				current: (number) =>
					number === 1
						? { number, by: "holmes:new", at: new Date().toISOString() }
						: { number, by: "watson:old2", at: new Date().toISOString() },
			},
		);

		expect(await runAction()).toBe(0);

		expect(operations("ClearFieldValue")).toEqual([]);
		expect(printed()).toContain(
			"left acme/api#1, whose claim changed after it was read",
		);
		expect(printed()).toContain(
			"left acme/api#2, whose claim changed after it was read",
		);
	});

	it("clears nothing once half the settle window since the second read has passed", async () => {
		let clock = 0;
		vi.spyOn(performance, "now").mockImplementation(() => {
			clock += 6_000;
			return clock;
		});
		const { operations } = claiming([
			{ number: 1, by: "watson:aaa", at: ago(61) },
		]);

		expect(await runAction()).toBe(0);
		expect(operations("ClearFieldValue")).toEqual([]);
		expect(printed()).toContain(
			"claims: acme#4: left acme/api#1, because half the 10-second settle window since it was read again passed before the clear, so a run may have claimed it in that time\n",
		);
		expect(printed()).toContain("claims: cleared 0 stale claims\n");
	});

	it("stops between the two claim fields when half the settle window passes", async () => {
		const times = [0, 1_000, 2_000, 6_000];
		vi.spyOn(performance, "now").mockImplementation(
			() => times.shift() ?? 20_000,
		);
		const { operations } = claiming([
			{ number: 1, by: "watson:aaa", at: ago(61) },
		]);

		expect(await runAction()).toBe(0);
		expect(operations("ClearFieldValue")).toEqual([
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_1", field: "F_by" }],
		]);
		expect(printed()).toContain(
			'cleared the claim field "Claimed by" on acme/api#1, and left the rest, because half the 10-second settle window since it was read again passed\n',
		);
	});

	it("warns that a clear which failed may still have applied after a takeover, and fails the run", async () => {
		const { operations } = claiming(
			[{ number: 1, by: "watson:aaa", at: ago(61) }],
			{ clear: { status: 502, body: { message: "Bad Gateway" } } },
		);

		expect(await runAction()).not.toBe(0);
		expect(operations("ClearFieldValue")).toEqual([
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_1", field: "F_by" }],
		]);
		expect(printed()).toContain(
			"claims: acme#4: acme/api#1: POST /graphql failed with 502: Bad Gateway. GitHub may still have applied the clear, after a run took the claim over, so check the claim on acme/api#1.\n",
		);
		expect(printed()).toContain("claims: cleared 0 stale claims\n");
	});

	it("reports a clear that GitHub answered after the settle window, because a run that took the item over in that time may have lost its claim", async () => {
		const times = [0, 1_000, 10_500];
		vi.spyOn(performance, "now").mockImplementation(
			() => times.shift() ?? 20_000,
		);
		const { operations } = claiming([
			{ number: 1, by: "watson:aaa", at: ago(61) },
		]);

		expect(await runAction()).not.toBe(0);
		expect(operations("ClearFieldValue")).toEqual([
			["ClearFieldValue", { project: "PVT_4", item: "PVTI_1", field: "F_by" }],
		]);
		expect(printed()).toContain(
			'claims: acme#4: cleared the claim field "Claimed by" on acme/api#1, but GitHub answered after the 10-second settle window since it was read again, so the clear may have removed the claim of a run that took it over in that time, and the rest was left. Check the claim on acme/api#1.\n',
		);
	});

	it("leaves an item that is no longer on the board", async () => {
		const { operations } = claiming(
			[{ number: 1, by: "watson:aaa", at: ago(61) }],
			{ gone: [1] },
		);

		expect(await runAction()).toBe(0);
		expect(operations("ClearFieldValue")).toEqual([]);
		expect(printed()).toContain(
			"claims: acme#4: left acme/api#1, which is no longer on the board\n",
		);
	});

	it("leaves a claim whose time is no longer stale on the second read", async () => {
		const { operations } = claiming(
			[{ number: 1, by: "watson:aaa", at: ago(61) }],
			{
				onResolve: () => {
					vi.spyOn(Date, "now").mockReturnValue(now - 10 * 60_000);
				},
			},
		);

		expect(await runAction()).toBe(0);
		expect(operations("ClearFieldValue")).toEqual([]);
		expect(printed()).toContain(
			"claims: acme#4: left acme/api#1, whose claim is no longer stale\n",
		);
	});

	it(`clears at most ${maxClaimClears} claims in a run and says how many it left`, async () => {
		const { operations } = claiming(
			Array.from({ length: 23 }, (_, index) => ({
				number: index + 1,
				by: `watson:${index}`,
				at: ago(120),
			})),
		);

		expect(await runAction()).toBe(0);
		expect(operations("ClearFieldValue")).toHaveLength(maxClaimClears * 2);
		expect(printed()).toContain(
			"claims: cleared 20 stale claims, and left 3 stale claims for the next run, which clears at most 20\n",
		);
	});
});

describe("the committed action bundle", () => {
	const root = new URL("../", import.meta.url);
	const action = parse(readFileSync(new URL("action.yml", root), "utf8")) as {
		runs: { using: string; main: string };
		inputs: Record<string, unknown>;
	};

	it("runs on the runner's Node, with the bundle the action names", () => {
		expect(action.runs.using).toBe("node24");
		expect(action.runs.main).toBe("action/index.js");
		expect(Object.keys(action.inputs)).toEqual([
			"owner",
			"chores",
			"flare-token",
			"settings-ref",
			"repository",
		]);
	});

	it("starts with no installed packages beside it", async () => {
		const folder = mkdtempSync(join(tmpdir(), "workbench-board-action-"));
		try {
			mkdirSync(join(folder, "action"));
			copyFileSync(new URL("package.json", root), join(folder, "package.json"));
			copyFileSync(
				new URL(action.runs.main, root),
				join(folder, "action", "index.js"),
			);
			const result = await new Promise<{ code: number | null; stdout: string }>(
				(resolve) => {
					execFile(
						process.execPath,
						[join(folder, "action", "index.js")],
						{
							cwd: folder,
							env: {
								PATH: process.env.PATH,
								INPUT_OWNER: "acme",
								INPUT_CHORES: "sweep",
							},
						},
						(error, stdout) =>
							resolve({
								code: error === null ? 0 : (error.code as number),
								stdout,
							}),
					);
				},
			);
			expect(result).toEqual({
				code: 1,
				stdout:
					"workbench-board: no chore is named sweep. The chores are flare, board, claims.\n",
			});
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it("documents a workflow that limits the board chore to the repository of a new issue", () => {
		const readme = readFileSync(new URL("README.md", root), "utf8");
		const section = readme.slice(
			readme.indexOf("## Run the chores as a GitHub Action"),
		);
		const workflows = [...section.matchAll(/```yaml\n([\s\S]*?)```/g)].map(
			(match) => parse(match[1] ?? "") as Record<string, unknown>,
		);
		const example = workflows.find((entry) =>
			Object.hasOwn((entry.on ?? {}) as object, "issues"),
		) as {
			on: { issues: { types: string[] } };
			concurrency: { group: string; "cancel-in-progress"?: boolean };
			jobs: Record<string, { steps: { uses?: string; with?: object }[] }>;
		};

		expect(example).toBeDefined();
		expect(example.on.issues.types).toEqual(["opened"]);
		expect(example.concurrency.group).toContain(`\${{ github.repository }}`);
		expect(example.concurrency["cancel-in-progress"] ?? false).toBe(false);
		const step = Object.values(example.jobs)
			.flatMap((job) => job.steps)
			.find((entry) => entry.uses?.startsWith("mike-bronner/workbench-board@"));
		const given = (step?.with ?? {}) as Record<string, unknown>;
		expect(
			Object.keys(given).filter((name) => !Object.hasOwn(action.inputs, name)),
		).toEqual([]);
		expect(given.chores).toBe("board");
		expect(given.repository).toBe(`\${{ github.repository }}`);
	});

	it("is a file the installed package leaves out", () => {
		const pkg = JSON.parse(
			readFileSync(fileURLToPath(new URL("package.json", root)), "utf8"),
		) as { files: string[] };
		expect(pkg.files).toEqual(["dist"]);
	});
});
