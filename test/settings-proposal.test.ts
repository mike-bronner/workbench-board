import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { createServer } from "../src/server.js";
import { parseSettings } from "../src/settings/load.js";
import { mapColumns } from "../src/settings/propose.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const adminToken = `gho_${"D1".repeat(18)}`;
const otherAdminToken = `gho_${"D2".repeat(18)}`;

interface Call {
	method: string;
	path: string;
	search: string;
	auth: string | undefined;
	operation: string | undefined;
	query: string | undefined;
	variables: Record<string, unknown> | undefined;
	body: Record<string, unknown> | undefined;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply;

type ExecFileCallback = (error: unknown, stdout: string) => void;
const execFileMock = vi.mocked(
	execFile as unknown as (
		command: string,
		args: string[],
		options: object,
		callback: ExecFileCallback,
	) => void,
);

let client: Client | undefined;

afterEach(async () => {
	await client?.close();
	client = undefined;
	execFileMock.mockReset();
});

const gh = "gh auth token --hostname github.com";

function fake(
	options: {
		env?: Record<string, string>;
		rest?: Record<string, Reply | Route>;
		graphql?: Record<string, Reply | Route>;
	} = {},
) {
	const calls: Call[] = [];
	const commands: string[] = [];
	for (const name of ["CI", "GITHUB_ACTIONS", "GITHUB_TOKEN"]) {
		vi.stubEnv(name, undefined);
	}
	for (const [name, value] of Object.entries(options.env ?? {})) {
		vi.stubEnv(name, value);
	}
	const tokens: Record<string, string> = {
		[gh]: adminToken,
		[`${gh} --user admin-two`]: otherAdminToken,
	};
	execFileMock.mockImplementation((name, args, _options, callback) => {
		const command = [name, ...args].join(" ");
		commands.push(command);
		const result = tokens[command];
		queueMicrotask(() =>
			result === undefined
				? callback(Object.assign(new Error("failed"), { code: 1 }), "")
				: callback(null, result),
		);
	});
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const body =
			typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const operation = /^(?:query|mutation) (\w+)/.exec(body?.query ?? "")?.[1];
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			search: url.search,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			operation,
			query: body?.query,
			variables: body?.variables,
			body: operation === undefined ? body : undefined,
		};
		calls.push(call);
		const route =
			operation === undefined
				? options.rest?.[`${call.method} ${call.path}`]
				: options.graphql?.[operation];
		const reply =
			route === undefined
				? { status: 404, body: { message: "Not Found" } }
				: typeof route === "function"
					? route(call)
					: route;
		return new Response(
			reply.body === undefined ? null : JSON.stringify(reply.body),
			{ status: reply.status },
		);
	});
	return { calls, commands };
}

async function connect() {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createServer().connect(serverSide);
	client = new Client({ name: "settings-test", version: "0.0.0" });
	await client.connect(clientSide);
	return client;
}

async function call(name: string, args: Record<string, unknown> = {}) {
	const result = await (client ?? (await connect())).callTool({
		name,
		arguments: args,
	});
	const text = (result.content as { type: string; text: string }[])
		.map((part) => part.text)
		.join("");
	return {
		isError: result.isError === true,
		text,
		json: () => JSON.parse(text),
	};
}

interface Page {
	repos: (string | null)[];
	next?: string;
}

function surveyRoute(
	typename: "Organization" | "User",
	columns: string[] | null,
	pages: Page[],
	login = "acme",
): Route {
	return (entry) => {
		const index =
			entry.variables?.after === null ? 0 : Number(entry.variables?.after);
		const page = pages[index] ?? { repos: [] };
		return {
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						__typename: typename,
						login,
						projectV2: {
							field:
								columns === null
									? null
									: {
											__typename: "ProjectV2SingleSelectField",
											options: columns.map((name) => ({ name })),
										},
							items: {
								pageInfo: {
									hasNextPage: page.next !== undefined,
									endCursor: page.next ?? null,
								},
								nodes: page.repos.map((name) =>
									name === null
										? { content: {} }
										: { content: { repository: { nameWithOwner: name } } },
								),
							},
						},
					},
				},
			},
		};
	};
}

const orgColumns = [
	"Inbox",
	"Ready",
	"In Progress",
	"Blocked",
	"Someday",
	"Done",
];

function orgBoard(pages: Page[] = [{ repos: ["acme/api"] }]) {
	return fake({
		graphql: { SurveyBoard: surveyRoute("Organization", orgColumns, pages) },
	});
}

function expectNoSecret(text: string) {
	for (const secret of [adminToken, otherAdminToken]) {
		expect(text).not.toContain(secret);
	}
}

describe("propose_settings", () => {
	it("maps the board's columns to states, names the unmapped ones and lists the owner's repositories", async () => {
		const { calls } = orgBoard([
			{ repos: ["acme/web", "other/lib", null], next: "1" },
			{ repos: ["acme/api", "ACME/web"] },
		]);

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
		});

		expect(result.isError).toBe(false);
		const proposal = result.json();
		expect(proposal.owner_type).toBe("organization");
		expect(proposal.status_field).toBe("single_select");
		expect(proposal.states).toEqual([
			{ state: "triage", column: "Inbox", on_board: true },
			{ state: "backlog", column: "Backlog", on_board: false },
			{ state: "ready", column: "Ready", on_board: true },
			{ state: "development", column: "In Progress", on_board: true },
			{ state: "review", column: "In review", on_board: false },
			{ state: "approved", column: "Approved", on_board: false },
			{ state: "escalated", column: "Blocked", on_board: true },
			{ state: "done", column: "Done", on_board: true },
		]);
		expect(proposal.unmapped_columns).toEqual(["Someday"]);
		expect(proposal.repos_on_board).toEqual(["acme/api", "acme/web"]);
		expect(proposal.other_owner_repos).toEqual(["other/lib"]);
		expect(proposal.all_items_read).toBe(true);
		expect(proposal.notes).toEqual(
			expect.arrayContaining([
				'The board has no column for backlog, review, approved, so the proposal names "Backlog", "In review", "Approved". After the settings are merged, setup_board adds them.',
				'No state maps to the column "Someday". Items there have no state, so no role moves them.',
				"Items from other/lib are on the board. A settings file governs only its own owner, so they are left out.",
			]),
		);
		expect(proposal.proposal.boards).toEqual([
			{
				owner: "acme",
				ownerType: "organization",
				project: 4,
				repos: ["acme/api", "acme/web"],
				statuses: {
					triage: "Inbox",
					backlog: "Backlog",
					ready: "Ready",
					development: "In Progress",
					review: "In review",
					approved: "Approved",
					escalated: "Blocked",
					done: "Done",
				},
			},
		]);
		for (const entry of calls) {
			expect(entry.query).toContain("items(first: 100, after: $after)");
		}
		expect(
			calls.map(({ operation, variables, auth }) => ({
				operation,
				variables,
				auth,
			})),
		).toEqual([
			{
				operation: "SurveyBoard",
				variables: { owner: "acme", number: 4, status: "Status", after: null },
				auth: adminToken,
			},
			{
				operation: "SurveyBoard",
				variables: { owner: "acme", number: 4, status: "Status", after: "1" },
				auth: adminToken,
			},
		]);
	});

	it("defaults an organization to two Apps, leaving unknown App ids as inputs and offering no file", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(proposal.proposal.identities).toEqual({
			"build-app": {
				mode: "app",
				appId: null,
				privateKey: {
					keychain: { service: "workbench-board", account: "build-app" },
					env: "BUILD_APP_KEY",
				},
			},
			"review-app": {
				mode: "app",
				appId: null,
				privateKey: {
					keychain: { service: "workbench-board", account: "review-app" },
					env: "REVIEW_APP_KEY",
				},
			},
		});
		expect(proposal.proposal.roles).toEqual({
			lestrade: {
				kind: "triage",
				identity: "build-app",
				transitions: [
					{ from: "triage", to: "backlog" },
					{ from: "triage", to: "escalated" },
				],
			},
			watson: {
				kind: "build",
				identity: "build-app",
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
				identity: "review-app",
				transitions: [
					{ from: "review", to: "approved" },
					{ from: "review", to: "development" },
					{ from: "review", to: "escalated" },
				],
			},
		});
		expect(proposal.proposal.claims).toEqual({
			byField: "Claimed by",
			atField: "Claimed at",
			staleAfterMinutes: 240,
		});
		expect(proposal.proposal.flare).toEqual({});
		expect(proposal.lanes).toEqual({
			lestrade: ["triage"],
			watson: ["ready", "development"],
			holmes: ["review"],
		});
		expect(proposal.fields).toEqual({ "acme#4": { priority: "Priority" } });
		expect(proposal.inputs_needed).toEqual([
			"identities.build-app.appId",
			"identities.review-app.appId",
		]);
		expect(proposal.file).toBeNull();
		expect(proposal.notes).toEqual(
			expect.arrayContaining([
				"Two Apps are proposed, because GitHub refuses a review by the pull request's author.",
				"Each App id still needed is an input: pass build_app_id and review_app_id, or fill the field in the proposal.",
			]),
		);
	});

	it("offers a file that the loader accepts once both App ids are given", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				build_app_id: 1002,
				review_app_id: 1003,
			})
		).json();

		expect(proposal.inputs_needed).toEqual([]);
		expect(parse(proposal.file)).toEqual(proposal.proposal);
		expect(proposal.proposal.identities["build-app"].appId).toBe(1002);
		expect(proposal.proposal.identities["review-app"].appId).toBe(1003);
		expect(parseSettings(proposal.file).roles.holmes?.identity).toBe(
			"review-app",
		);
	});

	it("keeps one App id as an input when only the other is given", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				build_app_id: 1002,
			})
		).json();

		expect(proposal.inputs_needed).toEqual(["identities.review-app.appId"]);
		expect(proposal.file).toBeNull();
	});

	it("proposes token identities on an organization when asked", async () => {
		orgBoard();

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				identities: "tokens",
			})
		).json();

		expect(proposal.proposal.identities).toEqual({
			"build-token": { mode: "token", env: "BUILD_TOKEN" },
			"review-token": { mode: "token", env: "REVIEW_TOKEN" },
		});
		expect(proposal.proposal.roles.holmes.identity).toBe("review-token");
		expect(proposal.proposal.roles.lestrade.identity).toBe("build-token");
		expect(proposal.notes).toContain(
			"GitHub refuses a review by the pull request's author, so set a login on each token identity, and give review-token a login other than build-token's.",
		);
		expect(proposal.inputs_needed).toEqual([]);
		expect(parse(proposal.file)).toEqual(proposal.proposal);
	});

	it("defaults a user-owned board to token identities", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute(
					"User",
					["Todo", "In Progress", "Done"],
					[{ repos: ["solo/app"] }],
					"solo",
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", project: 3 })
		).json();

		expect(proposal.owner_type).toBe("user");
		expect(proposal.proposal.boards[0].ownerType).toBe("user");
		expect(proposal.proposal.boards[0].statuses).toEqual({
			triage: "Triage",
			backlog: "Backlog",
			ready: "Todo",
			development: "In Progress",
			review: "In review",
			approved: "Approved",
			escalated: "Escalated",
			done: "Done",
		});
		expect(Object.keys(proposal.proposal.identities)).toEqual([
			"build-token",
			"review-token",
		]);
		expect(proposal.file).not.toBeNull();
		expect(proposal.notes).toContain(
			"An App cannot reach a user-owned board, so the proposal uses token identities.",
		);
	});

	it("names the ready, approved and escalated columns as missing on a board with the five older columns", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute(
					"User",
					["Triage", "Backlog", "In progress", "In review", "Done"],
					[{ repos: ["solo/app"] }],
					"solo",
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", project: 3 })
		).json();

		expect(proposal.states).toEqual([
			{ state: "triage", column: "Triage", on_board: true },
			{ state: "backlog", column: "Backlog", on_board: true },
			{ state: "ready", column: "Ready", on_board: false },
			{ state: "development", column: "In progress", on_board: true },
			{ state: "review", column: "In review", on_board: true },
			{ state: "approved", column: "Approved", on_board: false },
			{ state: "escalated", column: "Escalated", on_board: false },
			{ state: "done", column: "Done", on_board: true },
		]);
		expect(proposal.unmapped_columns).toEqual([]);
		expect(proposal.notes).toContain(
			'The board has no column for ready, approved, escalated, so the proposal names "Ready", "Approved", "Escalated". After the settings are merged, setup_board adds them.',
		);
		expect(parseSettings(proposal.file).boards[0]?.statuses).toEqual({
			triage: "Triage",
			backlog: "Backlog",
			ready: "Ready",
			development: "In progress",
			review: "In review",
			approved: "Approved",
			escalated: "Escalated",
			done: "Done",
		});
	});

	it("maps every state on a board with all eight columns, and the loader accepts the file", async () => {
		const columns = [
			"Triage",
			"Backlog",
			"Ready",
			"In progress",
			"In review",
			"Approved",
			"Escalated",
			"Done",
		];
		fake({
			graphql: {
				SurveyBoard: surveyRoute(
					"User",
					columns,
					[{ repos: ["solo/app"] }],
					"solo",
				),
			},
		});

		const proposal = (
			await call("propose_settings", { owner: "solo", project: 3 })
		).json();

		expect(
			proposal.states.map(
				({ column, on_board }: { column: string; on_board: boolean }) => [
					column,
					on_board,
				],
			),
		).toEqual(columns.map((column) => [column, true]));
		expect(proposal.unmapped_columns).toEqual([]);
		expect(
			proposal.notes.filter((note: string) =>
				note.startsWith("The board has no column"),
			),
		).toEqual([]);
		const settings = parseSettings(proposal.file);
		expect(settings.roles.watson?.lane).toEqual(["ready", "development"]);
		expect(settings.roles.holmes?.transitions).not.toContainEqual({
			from: "review",
			to: "done",
		});
		expect(proposal.lanes).toEqual({
			lestrade: ["triage"],
			watson: ["ready", "development"],
			holmes: ["review"],
		});
	});

	it("refuses Apps on a user-owned board", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute("User", [], [{ repos: ["solo/app"] }], "solo"),
			},
		});

		const result = await call("propose_settings", {
			owner: "solo",
			project: 3,
			identities: "apps",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"solo is a user account, and an App cannot reach a user-owned board, so its settings use token identities",
		);
	});

	it("refuses App ids with token identities", async () => {
		orgBoard();

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
			identities: "tokens",
			review_app_id: 1003,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"build_app_id and review_app_id apply only to App identities",
		);
	});

	it("refuses an empty board with no repositories given, and takes them as an input", async () => {
		fake({
			graphql: {
				SurveyBoard: surveyRoute("Organization", null, [{ repos: [] }]),
			},
		});

		const refused = await call("propose_settings", {
			owner: "acme",
			project: 4,
		});
		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				repos: ["acme/api"],
			})
		).json();

		expect(refused.isError).toBe(true);
		expect(refused.text).toBe(
			"the board acme#4 holds no issue or pull request of acme, so no repository was found. Pass repos: the repositories of acme that this board serves.",
		);
		expect(proposal.status_field).toBe("missing");
		expect(proposal.proposal.boards[0].repos).toEqual(["acme/api"]);
		expect(
			proposal.states.every(({ on_board }: { on_board: boolean }) => !on_board),
		).toBe(true);
		expect(proposal.notes).toContain(
			"The board has no Status field. After the settings are merged, setup_board creates it with every column.",
		);
		expect(proposal.notes).toContain(
			'The board has no column for triage, backlog, ready, development, review, approved, escalated, done, so the proposal names "Triage", "Backlog", "Ready", "In progress", "In review", "Approved", "Escalated", "Done". After the settings are merged, setup_board adds them.',
		);
	});

	it("reads at most 50 pages and says when the board has more items than it read", async () => {
		const { calls } = orgBoard(
			Array.from({ length: 60 }, (_, index) => ({
				repos: ["acme/api"],
				next: String(index + 1),
			})),
		);

		const proposal = (
			await call("propose_settings", { owner: "acme", project: 4 })
		).json();

		expect(proposal.all_items_read).toBe(false);
		expect(proposal.notes).toContain(
			"The board has more items than were read, so the repository list may be incomplete. Pass any missing repository in repos.",
		);
		const surveys = calls.filter((entry) => entry.operation === "SurveyBoard");
		expect(surveys).toHaveLength(50);
		expect(surveys.map((entry) => entry.variables?.after)).toEqual([
			null,
			...Array.from({ length: 49 }, (_, index) => String(index + 1)),
		]);
	});

	it("notes a Status field that is not a single select, and a page with no cursor", async () => {
		fake({
			graphql: {
				SurveyBoard: {
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								__typename: "Organization",
								login: "acme",
								projectV2: {
									field: { __typename: "ProjectV2Field" },
									items: {
										pageInfo: { hasNextPage: true, endCursor: null },
										nodes: [
											{
												content: { repository: { nameWithOwner: "acme/api" } },
											},
										],
									},
								},
							},
						},
					},
				},
			},
		});

		const proposal = (
			await call("propose_settings", {
				owner: "acme",
				project: 4,
				repos: ["ACME/API", "acme/web"],
			})
		).json();

		expect(proposal.status_field).toBe("not_single_select");
		expect(proposal.columns).toEqual([]);
		expect(proposal.all_items_read).toBe(false);
		expect(proposal.proposal.boards[0].repos).toEqual(["acme/api", "acme/web"]);
		expect(proposal.notes).toContain(
			"The board's Status field is not a single select. check_setup reports it, and a person must fix it on the board.",
		);
	});

	it("refuses a board the login cannot read", async () => {
		fake({
			graphql: {
				SurveyBoard: {
					status: 200,
					body: {
						data: {
							repositoryOwner: {
								__typename: "Organization",
								login: "acme",
								projectV2: null,
							},
						},
					},
				},
			},
		});

		const result = await call("propose_settings", {
			owner: "acme",
			project: 9,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no project acme#9 that the setup login can read",
		);
	});

	it("checks an edited proposal with the loader, reading nothing from GitHub", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted);
		edited.boards[0].statuses.review = "Code review";

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.proposal).toEqual(edited);
		expect(parseSettings(result.file).boards[0]?.statuses.review).toBe(
			"Code review",
		);
		expect(calls).toEqual([]);
	});

	it("shows a lane an edited proposal names, beside the lanes its transitions give", async () => {
		fake();
		const edited = structuredClone(accepted);
		Object.assign(edited.roles.watson, { lane: ["development"] });

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.lanes).toEqual({
			lestrade: ["triage"],
			watson: ["development"],
			holmes: ["review"],
		});
		expect(parseSettings(result.file).roles.watson?.lane).toEqual([
			"development",
		]);
	});

	it("shows the fields map an edited proposal names", async () => {
		fake();
		const edited = structuredClone(accepted);
		Object.assign(edited.boards[0], {
			fields: { priority: "WSJF", job_size: "Size" },
		});

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.fields).toEqual({
			"acme#4": { priority: "WSJF", job_size: "Size" },
		});
		expect(parseSettings(result.file).boards[0]?.fields).toEqual({
			priority: "WSJF",
			job_size: "Size",
		});
	});

	it("refuses an invalid edited proposal with the loader's messages", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted);
		edited.roles.watson.transitions[0] = { from: "backlog", to: "shipping" };

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- roles.watson.transitions[0].to: no board maps this state",
		);
		expect(calls).toEqual([]);
	});

	it("refuses an edited proposal for another owner's board or repository", async () => {
		fake();
		const edited = structuredClone(accepted);
		edited.boards[0].repos = ["acme/api", "other/lib"];

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- boards[0].repos[1]: the repository must belong to acme, whose .github repository holds this file",
		);
	});

	it("refuses an edited proposal that holds a secret, without repeating it", async () => {
		fake();
		const edited = structuredClone(accepted);
		edited.flare = { [adminToken]: "acme/api" };

		const result = await call("propose_settings", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toContain("holds what looks like a GitHub token");
		expectNoSecret(result.text);
	});

	it("checks an edited proposal whose App id is still an input, and offers no file", async () => {
		fake();
		const edited = structuredClone(accepted) as Record<string, unknown> & {
			identities: Record<string, { appId: unknown }>;
		};
		const reviewApp = edited.identities["review-app"];
		if (reviewApp !== undefined) reviewApp.appId = null;

		const result = (
			await call("propose_settings", { owner: "acme", proposal: edited })
		).json();

		expect(result.inputs_needed).toEqual(["identities.review-app.appId"]);
		expect(result.file).toBeNull();
	});

	it("refuses an edited proposal beside board inputs", async () => {
		const { calls } = fake();

		const result = await call("propose_settings", {
			owner: "acme",
			project: 4,
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"pass either a proposal to check, or the board inputs to build one, not both",
		);
		expect(calls).toEqual([]);
	});

	it("refuses a call with neither a project nor a proposal", async () => {
		const { calls } = fake();

		const result = await call("propose_settings", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"pass the board's project number, or a proposal to check",
		);
		expect(calls).toEqual([]);
	});

	it("acts as the gh login it is given", async () => {
		const { calls } = orgBoard();

		await call("propose_settings", {
			owner: "acme",
			project: 4,
			login: "admin-two",
		});

		expect(calls.map((entry) => entry.auth)).toEqual([otherAdminToken]);
	});
});

const acceptedBoard = {
	owner: "acme",
	ownerType: "organization",
	project: 4,
	repos: ["acme/api"],
	statuses: {
		triage: "Inbox",
		backlog: "Ready",
		development: "In progress",
		review: "In review",
		done: "Done",
	} as Record<string, string>,
};

const accepted = {
	boards: [acceptedBoard] as [typeof acceptedBoard],
	identities: {
		"build-app": {
			mode: "app",
			appId: 1002,
			privateKey: {
				keychain: { service: "workbench-board", account: "build-app" },
				env: "BUILD_APP_KEY",
			},
		},
		"review-app": {
			mode: "app",
			appId: 1003,
			privateKey: {
				keychain: { service: "workbench-board", account: "review-app" },
				env: "REVIEW_APP_KEY",
			},
		},
	},
	roles: {
		lestrade: {
			kind: "triage",
			identity: "build-app",
			transitions: [{ from: "triage", to: "backlog" }],
		},
		watson: {
			kind: "build",
			identity: "build-app",
			transitions: [
				{ from: "backlog", to: "development" },
				{ from: "development", to: "review" },
			],
		},
		holmes: {
			kind: "review",
			identity: "review-app",
			transitions: [
				{ from: "review", to: "done" },
				{ from: "review", to: "development" },
			],
		},
	},
	claims: {
		byField: "Claimed by",
		atField: "Claimed at",
		staleAfterMinutes: 240,
	},
	flare: {} as Record<string, string>,
};

const base = "/repos/acme/.github";

interface Remote {
	files: Record<string, { sha: string; text: string }>;
	branches: Record<string, string>;
	pulls: { number: number; html_url: string; head: string }[];
}

const fileReply = (file: { sha: string; text: string }): Reply => ({
	status: 200,
	body: {
		type: "file",
		sha: file.sha,
		encoding: "base64",
		content: Buffer.from(file.text).toString("base64"),
	},
});

function remote(state: Remote, extra: Record<string, Reply | Route> = {}) {
	return fake({
		rest: {
			[`GET ${base}`]: { status: 200, body: { default_branch: "main" } },
			[`GET ${base}/pulls`]: (entry) => {
				const query = new URLSearchParams(entry.search);
				return {
					status: 200,
					body: state.pulls.filter(
						(pull) =>
							query.get("state") === "open" &&
							query.get("head") === `acme:${pull.head}`,
					),
				};
			},
			[`GET ${base}/contents/.workbench-board.yml`]: (entry) => {
				const ref = new URLSearchParams(entry.search).get("ref") ?? "";
				const file = state.files[ref];
				return file === undefined
					? { status: 404, body: { message: "Not Found" } }
					: fileReply(file);
			},
			[`GET ${base}/git/ref/heads/main`]: {
				status: 200,
				body: { object: { sha: "c0ffee" } },
			},
			[`POST ${base}/git/refs`]: (entry) => {
				const ref = String(entry.body?.ref).replace("refs/heads/", "");
				if (ref in state.branches) {
					return {
						status: 422,
						body: { message: "Reference already exists" },
					};
				}
				state.branches[ref] = String(entry.body?.sha);
				const main = state.files.main;
				if (main !== undefined) state.files[ref] = { ...main };
				return { status: 201, body: { ref: entry.body?.ref } };
			},
			[`PUT ${base}/contents/.workbench-board.yml`]: (entry) => {
				const branch = String(entry.body?.branch);
				state.files[branch] = {
					sha: "new-sha",
					text: Buffer.from(String(entry.body?.content), "base64").toString(),
				};
				return { status: 200, body: { content: { sha: "new-sha" } } };
			},
			[`POST ${base}/pulls`]: (entry) => {
				const pull = {
					number: 7,
					html_url: "https://github.com/acme/.github/pull/7",
					head: String(entry.body?.head),
				};
				state.pulls.push(pull);
				return { status: 201, body: pull };
			},
			...extra,
		},
	});
}

const writes = (calls: Call[]) =>
	calls.filter((entry) => entry.method !== "GET");

async function acceptedFile() {
	fake();
	const { file } = (
		await call("propose_settings", { owner: "acme", proposal: accepted })
	).json();
	return file as string;
}

const branchOf = (text: string) =>
	`workbench-board/settings-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

describe("open_settings_pr", () => {
	it("creates a branch and the file, and opens a pull request as the person's gh login", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = { files: {}, branches: {}, pulls: [] };
		const { calls } = remote(state);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			created: true,
			replaces: false,
			pull_request: {
				number: 7,
				url: "https://github.com/acme/.github/pull/7",
			},
			branch,
			message:
				"opened a pull request that adds .workbench-board.yml to acme/.github",
		});
		expect(
			calls.map(({ method, path, search }) => `${method} ${path}${search}`),
		).toEqual([
			`GET ${base}`,
			`GET ${base}/pulls?state=open&head=acme%3A${encodeURIComponent(branch)}`,
			`GET ${base}/contents/.workbench-board.yml?ref=main`,
			`GET ${base}/git/ref/heads/main`,
			`POST ${base}/git/refs`,
			`GET ${base}/contents/.workbench-board.yml?ref=${encodeURIComponent(branch)}`,
			`PUT ${base}/contents/.workbench-board.yml`,
			`POST ${base}/pulls`,
		]);
		for (const entry of calls) expect(entry.auth).toBe(adminToken);
		const [ref, put, pull] = writes(calls);
		expect(ref?.body).toEqual({ ref: `refs/heads/${branch}`, sha: "c0ffee" });
		expect(put?.body).toEqual({
			message: "Add the workbench-board settings",
			content: Buffer.from(file).toString("base64"),
			branch,
		});
		expect(state.files[branch]?.text).toBe(file);
		expect(state.files.main).toBeUndefined();
		expect(pull?.body).toMatchObject({
			title: "Add the workbench-board settings",
			head: branch,
			base: "main",
		});
		const body = String(pull?.body?.body);
		expect(body).toContain(
			"This pull request adds `.workbench-board.yml`, the settings file that workbench-board reads for the boards and repositories of acme.",
		);
		expect(body).toContain(
			'- The board acme#4 serves acme/api. Its states and Status columns: triage is "Inbox", backlog is "Ready", development is "In progress", review is "In review", done is "Done".',
		);
		expect(body).toContain(
			"- holmes works as review, as the App identity review-app.",
		);
		expect(body).not.toContain("replaces");
		for (const name of ["BUILD_APP_KEY", "REVIEW_APP_KEY", "keychain"]) {
			expect(body).not.toContain(name);
		}
		expectNoSecret(
			result.text + JSON.stringify(calls.map((entry) => entry.body)),
		);
	});

	it("replaces an existing file and says so", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = {
			files: { main: { sha: "old-sha", text: "boards: []\n" } },
			branches: {},
			pulls: [],
		};
		const { calls } = remote(state);

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result.replaces).toBe(true);
		expect(result.message).toBe(
			"opened a pull request that replaces .workbench-board.yml in acme/.github",
		);
		const [, put, pull] = writes(calls);
		expect(put?.body).toEqual({
			message: "Replace the workbench-board settings",
			content: Buffer.from(file).toString("base64"),
			branch,
			sha: "old-sha",
		});
		expect(pull?.body?.title).toBe("Replace the workbench-board settings");
		expect(String(pull?.body?.body)).toContain(
			"The file already exists on main. This pull request replaces all of it.",
		);
		expect(state.files.main?.text).toBe("boards: []\n");
	});

	it("opens no second pull request for the same proposal", async () => {
		await acceptedFile();
		const state: Remote = { files: {}, branches: {}, pulls: [] };
		const { calls } = remote(state);

		const first = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();
		const writesBefore = writes(calls).length;
		const second = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(first.created).toBe(true);
		expect(second).toEqual({
			created: false,
			pull_request: first.pull_request,
			branch: first.branch,
			message:
				"a pull request for this proposal is already open, so no second one was opened",
		});
		expect(writes(calls)).toHaveLength(writesBefore);
		expect(state.pulls).toHaveLength(1);
	});

	it("reuses the branch of an earlier run that holds the file, and only opens the pull request", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = {
			files: { [branch]: { sha: "kept", text: file } },
			branches: { [branch]: "c0ffee" },
			pulls: [],
		};
		const { calls } = remote(state);

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result.created).toBe(true);
		expect(
			writes(calls).map(({ method, path }) => `${method} ${path}`),
		).toEqual([`POST ${base}/git/refs`, `POST ${base}/pulls`]);
	});

	it("returns the open pull request when one appears while it opens its own", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const state: Remote = { files: {}, branches: {}, pulls: [] };
		const { calls } = remote(state, {
			[`POST ${base}/pulls`]: () => {
				state.pulls.push({
					number: 9,
					html_url: "https://github.com/acme/.github/pull/9",
					head: branch,
				});
				return {
					status: 422,
					body: { message: "A pull request already exists" },
				};
			},
		});

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result).toEqual({
			created: false,
			pull_request: {
				number: 9,
				url: "https://github.com/acme/.github/pull/9",
			},
			branch,
			message:
				"a pull request for this proposal is already open, so no second one was opened",
		});
		expect(
			writes(calls).map(({ method, path }) => `${method} ${path}`),
		).toEqual([
			`POST ${base}/git/refs`,
			`PUT ${base}/contents/.workbench-board.yml`,
			`POST ${base}/pulls`,
		]);
		expect(calls.at(-1)).toMatchObject({
			method: "GET",
			path: `${base}/pulls`,
		});
	});

	it("names the leftover branch to delete when it is already part of the default branch", async () => {
		const file = await acceptedFile();
		const branch = branchOf(file);
		const { calls } = remote(
			{
				files: { [branch]: { sha: "kept", text: file } },
				branches: { [branch]: "c0ffee" },
				pulls: [],
			},
			{
				[`POST ${base}/pulls`]: {
					status: 422,
					body: { message: "Validation Failed" },
				},
				[`GET ${base}/compare/main...${branch}`]: {
					status: 200,
					body: { ahead_by: 0 },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			`the branch ${branch} in acme/.github is already part of main, so GitHub opens no pull request from it. Delete that branch, then run open_settings_pr again.`,
		);
		expect(
			writes(calls).map(({ method, path }) => `${method} ${path}`),
		).toEqual([`POST ${base}/git/refs`, `POST ${base}/pulls`]);
	});

	for (const [label, compare] of [
		[
			"a branch ahead of the default branch",
			{ status: 200, body: { ahead_by: 1 } },
		],
		[
			"a comparison that fails",
			{ status: 500, body: { message: "Server Error" } },
		],
	] as const) {
		it(`reports a refused pull request when none is open, with ${label}`, async () => {
			const file = await acceptedFile();
			remote(
				{ files: {}, branches: {}, pulls: [] },
				{
					[`POST ${base}/pulls`]: {
						status: 422,
						body: { message: "Validation Failed" },
					},
					[`GET ${base}/compare/main...${branchOf(file)}`]: compare,
				},
			);

			const result = await call("open_settings_pr", {
				owner: "acme",
				proposal: accepted,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				`POST ${base}/pulls failed with 422: Validation Failed`,
			);
		});
	}

	it("reports a refused pull request when none is open", async () => {
		await acceptedFile();
		remote(
			{ files: {}, branches: {}, pulls: [] },
			{
				[`POST ${base}/pulls`]: {
					status: 422,
					body: { message: "Validation Failed" },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			`POST ${base}/pulls failed with 422: Validation Failed`,
		);
	});

	it("opens nothing when the default branch already holds the file", async () => {
		const file = await acceptedFile();
		const { calls } = remote({
			files: { main: { sha: "same", text: file } },
			branches: {},
			pulls: [],
		});

		const result = (
			await call("open_settings_pr", { owner: "acme", proposal: accepted })
		).json();

		expect(result).toEqual({
			created: false,
			pull_request: null,
			branch: null,
			message: "main already holds this file, so no pull request is needed",
		});
		expect(writes(calls)).toEqual([]);
	});

	it("reports a missing .github repository with how to create it, and creates nothing", async () => {
		await acceptedFile();
		const { calls } = fake();

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no .github repository of acme that the setup login can read, so no pull request was opened. This tool never creates that repository, because creating a repository for acme is your decision. To create it, run gh repo create acme/.github --public --add-readme, or create a repository named .github under acme on GitHub with a README. A public repository lets CI read the settings with the GitHub Actions token. Then run open_settings_pr again.",
		);
		expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
			`GET ${base}`,
		]);
	});

	it("refuses a default branch with the name of the settings branch, writing nothing", async () => {
		const file = await acceptedFile();
		const { calls } = remote(
			{ files: {}, branches: {}, pulls: [] },
			{
				[`GET ${base}`]: {
					status: 200,
					body: { default_branch: branchOf(file) },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the default branch of acme/.github has the name of the settings branch, so no pull request was opened",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("reports a .github repository with no commit, and writes nothing", async () => {
		await acceptedFile();
		const { calls } = remote(
			{ files: {}, branches: {}, pulls: [] },
			{
				[`GET ${base}/git/ref/heads/main`]: {
					status: 409,
					body: { message: "Git Repository is empty." },
				},
			},
		);

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: accepted,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github has no commit on its default branch yet, so no pull request was opened. Add a first commit, such as a README, then run open_settings_pr again.",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("refuses a proposal whose App id is still an input, calling nothing", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted) as Record<string, unknown> & {
			identities: Record<string, { appId: unknown }>;
		};
		const buildApp = edited.identities["build-app"];
		if (buildApp !== undefined) buildApp.appId = null;

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"fill these fields before opening a pull request: identities.build-app.appId",
		);
		expect(calls).toEqual([]);
	});

	it("refuses an invalid proposal with the loader's messages, calling nothing", async () => {
		const { calls } = fake();
		const edited = structuredClone(accepted);
		edited.boards[0].owner = "other";

		const result = await call("open_settings_pr", {
			owner: "acme",
			proposal: edited,
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml is not valid settings:\n- boards[0].owner: the board must belong to acme, whose .github repository holds this file",
		);
		expect(calls).toEqual([]);
	});
});

describe("settings tools in CI", () => {
	for (const [tool, args] of [
		["propose_settings", { owner: "acme", project: 4 }],
		["open_settings_pr", { owner: "acme", proposal: accepted }],
	] as const) {
		for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }] as Record<
			string,
			string
		>[]) {
			it(`${tool} refuses with ${Object.keys(env)[0]} set, before any call`, async () => {
				const { calls, commands } = fake({
					env: { ...env, GITHUB_TOKEN: adminToken },
				});

				const result = await call(tool, args);

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"propose_settings and open_settings_pr act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.",
				);
				expect(calls).toEqual([]);
				expect(commands).toEqual([]);
			});
		}
	}
});

describe("mapColumns", () => {
	it.each([
		[
			[
				"Needs triage",
				"Backlog",
				"To do",
				"Doing",
				"Code review",
				"Ready to merge",
				"On hold",
				"Shipped",
			],
		],
		[
			[
				"untriaged",
				"BACKLOG",
				"Up next",
				"WIP",
				"Needs review",
				"Accepted",
				"Needs input",
				"Closed",
			],
		],
		[
			[
				"New",
				"Backlog",
				"Todo",
				"In development",
				"Review",
				"Ready for merge",
				"Blocked",
				"Released",
			],
		],
		[
			[
				"Inbox",
				"Backlog",
				"Ready for development",
				"In progress",
				"In review",
				"Approved",
				"Escalated",
				"Completed",
			],
		],
	])(
		"maps the common column names %j to the eight states in order",
		(columns) => {
			const mapped = mapColumns(columns);

			expect(Object.keys(mapped.statuses)).toEqual([
				"triage",
				"backlog",
				"ready",
				"development",
				"review",
				"approved",
				"escalated",
				"done",
			]);
			expect(Object.values(mapped.statuses)).toEqual(columns);
			expect(mapped.added).toEqual([]);
			expect(mapped.unmapped).toEqual([]);
		},
	);

	it("maps Ready to the ready state and proposes a new Backlog column", () => {
		const mapped = mapColumns(["Ready"]);

		expect(mapped.statuses.ready).toBe("Ready");
		expect(mapped.statuses.backlog).toBe("Backlog");
		expect(mapped.added).toContainEqual({
			state: "backlog",
			column: "Backlog",
		});
	});
});
