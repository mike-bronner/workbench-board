import { execFile } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noBoardLoaded } from "../src/board/registry.js";
import { createServer } from "../src/server.js";
import { answer } from "../src/tools/respond.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const settingsToken = `ghp_${"S5".repeat(18)}`;
const buildToken = `ghp_${"B6".repeat(18)}`;
const reviewToken = `ghp_${"R7".repeat(18)}`;
const ghActive = `gho_${"A8".repeat(18)}`;

interface Call {
	method: string;
	path: string;
	auth: string | undefined;
	operation: string | undefined;
	variables: Record<string, unknown> | undefined;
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

const ciEnv = {
	CI: "true",
	GITHUB_TOKEN: settingsToken,
	BUILD_TOKEN: buildToken,
	REVIEW_TOKEN: reviewToken,
};

function fake(
	options: {
		env?: Record<string, string>;
		commands?: Record<string, string>;
		rest?: Record<string, Reply | Route>;
		graphql?: Record<string, Reply | Route>;
	} = {},
) {
	const calls: Call[] = [];
	for (const name of [
		"CI",
		"GITHUB_ACTIONS",
		"GITHUB_TOKEN",
		"BUILD_TOKEN",
		"REVIEW_TOKEN",
		"WORKBENCH_BOARD_OWNERS",
	]) {
		vi.stubEnv(name, undefined);
	}
	for (const [name, value] of Object.entries(options.env ?? ciEnv)) {
		vi.stubEnv(name, value);
	}
	execFileMock.mockImplementation((name, args, _options, callback) => {
		const result = options.commands?.[[name, ...args].join(" ")];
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
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			operation: /^query (\w+)/.exec(body?.query ?? "")?.[1],
			variables: body?.variables,
		};
		calls.push(call);
		const route =
			call.operation === undefined
				? options.rest?.[`${call.method} ${call.path}`]
				: options.graphql?.[call.operation];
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
	return { calls };
}

const roles = `
identities:
  build-token:
    mode: token
    env: BUILD_TOKEN
  review-token:
    mode: token
    env: REVIEW_TOKEN
roles:
  lestrade:
    kind: triage
    identity: build-token
    transitions:
      - from: triage
        to: backlog
  watson:
    kind: build
    identity: build-token
    transitions:
      - from: backlog
        to: development
      - from: development
        to: review
  holmes:
    kind: review
    identity: review-token
    transitions:
      - from: review
        to: done
      - from: review
        to: development
claims:
  byField: Claimed by
  atField: Claimed at
  staleAfterMinutes: 240
`;

const acmeBoard = `
  - owner: acme
    ownerType: organization
    project: 4
    repos: [acme/api, acme/web]
    statuses:
      triage: Inbox
      backlog: Backlog
      development: In progress
      review: In review
      done: Done`;

const globexBoard = `
  - owner: globex
    ownerType: organization
    project: 12
    repos: [globex/portal]
    statuses:
      triage: New
      backlog: Ready
      development: Doing
      review: Code review
      done: Shipped`;

const settingsFile = (...boards: string[]) =>
	`boards:${boards.join("")}\n${roles}`;

const contents = (text: string): Reply => ({
	status: 200,
	body: {
		type: "file",
		encoding: "base64",
		content: Buffer.from(text).toString("base64"),
	},
});

const settingsRoute = (owner: string) =>
	`GET /repos/${owner}/.github/contents/.workbench-board.yml`;

function issue(
	repo: string,
	number: number,
	options: {
		kind?: "Issue" | "PullRequest";
		labels?: string[];
		created?: string;
		state?: string;
		labelCount?: number;
	} = {},
) {
	return {
		__typename: options.kind ?? "Issue",
		id: `${options.kind === "PullRequest" ? "PR" : "I"}_${repo}_${number}`,
		number,
		title: `Item ${number}`,
		url: `https://github.com/${repo}/issues/${number}`,
		state: options.state ?? "OPEN",
		createdAt: options.created ?? "2026-11-01T00:00:00Z",
		updatedAt: "2026-11-20T00:00:00Z",
		repository: { nameWithOwner: repo },
		labels: {
			totalCount: options.labelCount ?? (options.labels ?? []).length,
			nodes: (options.labels ?? []).map((name) => ({ name })),
		},
		assignees: { nodes: [{ login: "jdoe" }] },
	};
}

function page(
	nodes: { id: string; status: string | null; content: unknown }[],
	next: string | null = null,
	hasNextPage = next !== null,
): Reply {
	return {
		status: 200,
		body: {
			data: {
				repositoryOwner: {
					projectV2: {
						items: {
							pageInfo: { hasNextPage, endCursor: next },
							nodes: nodes.map((node) => ({
								id: node.id,
								status: node.status === null ? null : { name: node.status },
								content: node.content,
							})),
						},
					},
				},
			},
		},
	};
}

async function connect() {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createServer().connect(serverSide);
	client = new Client({ name: "board-test", version: "0.0.0" });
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

function expectNoSecret(text: string) {
	for (const secret of [settingsToken, buildToken, reviewToken, ghActive]) {
		expect(text).not.toContain(secret);
	}
}

const statusValue = (name: string) => ({
	__typename: "ProjectV2ItemFieldSingleSelectValue",
	name,
	optionId: `opt-${name}`,
	field: { name: "Status" },
});

function resolved(content: unknown, projects: unknown[], totalCount?: number) {
	return {
		status: 200,
		body: {
			data: {
				repository: {
					issueOrPullRequest: {
						...(content as object),
						projectItems: {
							totalCount: totalCount ?? projects.length,
							nodes: projects,
						},
					},
				},
			},
		},
	};
}

const acmeProjectItem = (values: unknown[]) => ({
	id: "PVTI_7",
	project: { id: "PVT_acme4", number: 4, owner: { login: "acme" } },
	fieldValues: { nodes: values },
});

const catalog: Reply = {
	status: 200,
	body: {
		data: {
			node: {
				fields: {
					totalCount: 3,
					nodes: [
						{ id: "F_title", name: "Title", dataType: "TITLE" },
						{
							id: "F_status",
							name: "Status",
							dataType: "SINGLE_SELECT",
							options: [
								{ id: "opt-Backlog", name: "Backlog" },
								{ id: "opt-In progress", name: "In progress" },
							],
						},
						{
							id: "F_sprint",
							name: "Sprint",
							dataType: "ITERATION",
							configuration: {
								iterations: [
									{
										id: "it1",
										title: "Sprint 1",
										startDate: "2026-11-02",
										duration: 14,
									},
								],
							},
						},
					],
				},
			},
		},
	},
};

describe("settings loading", () => {
	it("loads an owner's settings on first touch, once, with the settings token", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [
					acmeProjectItem([statusValue("Backlog")]),
				]),
				FieldCatalog: catalog,
			},
		});
		await connect();
		expect(calls).toEqual([]);

		await call("get_item", { item: "acme/api#7", role: "watson" });
		await call("get_item", { item: "acme/web#7", role: "watson" });

		const settingsReads = calls.filter((entry) =>
			entry.path.endsWith(".workbench-board.yml"),
		);
		expect(settingsReads).toEqual([
			expect.objectContaining({
				path: "/repos/acme/.github/contents/.workbench-board.yml",
				auth: settingsToken,
			}),
		]);
		expect(
			calls.filter((entry) => entry.operation !== undefined)[0],
		).toMatchObject({ auth: buildToken });
	});

	it("reads the settings as gh's active login on a local run", async () => {
		const { calls } = fake({
			env: {},
			commands: {
				"gh auth token --hostname github.com": ghActive,
			},
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("describe_board", { repo: "acme/api" });

		expect(calls[0]).toMatchObject({
			path: settingsRoute("acme").slice(4),
			auth: ghActive,
		});
		expect(result.json()).toMatchObject({ repo: "acme/api", governed: true });
		expectNoSecret(result.text);
	});

	it("loads the owners named in the environment at start", async () => {
		const { calls } = fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "globex, acme" },
			rest: {
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
			},
			graphql: {
				BoardItems: page([]),
			},
		});
		await connect();

		expect(calls.map((entry) => entry.path)).toEqual([
			"/repos/globex/.github/contents/.workbench-board.yml",
			"/repos/acme/.github/contents/.workbench-board.yml",
		]);
		const listed = await call("list_items", { role: "watson" });
		expect(listed.json().boards).toEqual([
			{ owner: "globex", number: 12 },
			{ owner: "acme", number: 4 },
		]);
	});

	it("names an owner in the environment that has no settings when no board loads", async () => {
		fake({ env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "globex" } });

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			`${noBoardLoaded}\nThe settings of globex did not load: globex/.github/.workbench-board.yml is not valid settings:\n- the file does not exist`,
		);
	});

	it("tells the agent that no board is loaded rather than listing nothing", async () => {
		const { calls } = fake();

		for (const args of [{}, { lane: "watson" }, { states: ["development"] }]) {
			const result = await call("list_items", { role: "watson", ...args });

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"no board is loaded yet. Pass an owner, or set WORKBENCH_BOARD_OWNERS to the owners whose settings to load.",
			);
		}
		const described = await call("describe_board");
		expect(described.text).toBe(noBoardLoaded);
		expect(calls).toEqual([]);
	});

	it("lists the boards that load, and names an owner whose settings do not", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme,globex" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("globex")]: contents("boards: []\n"),
			},
			graphql: { BoardItems: page([]) },
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError, result.text).toBe(false);
		expect(result.json()).toEqual({
			boards: [{ owner: "acme", number: 4 }],
			settings_errors: [
				{
					owner: "globex",
					error: expect.stringMatching(
						/^globex\/\.github\/\.workbench-board\.yml is not valid settings:/,
					),
				},
			],
			items: [],
		});
	});

	it("refuses an environment entry that is not a login without repeating it", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: `acme,${buildToken}` },
		});

		const result = await call("describe_board");

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"WORKBENCH_BOARD_OWNERS is not valid settings:\n- entry 2: expected a GitHub user or organization login",
		);
		expectNoSecret(result.text);
	});

	const hostile = settingsFile(
		acmeBoard.replace(
			"repos: [acme/api, acme/web]",
			"repos: [evil/x, acme/api]",
		),
	);

	it("rejects a file that claims another owner's board or repository", async () => {
		fake({ rest: { [settingsRoute("evil")]: contents(hostile) } });

		const result = await call("get_item", { item: "evil/x#1", role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			[
				"evil/.github/.workbench-board.yml is not valid settings:",
				"- boards[0].owner: the board must belong to evil, whose .github repository holds this file",
				"- boards[0].repos[1]: the repository must belong to evil, whose .github repository holds this file",
			].join("\n"),
		);
	});

	it("still resolves the operator's repos after a hostile owner is touched", async () => {
		const { calls } = fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("evil")]: contents(hostile),
			},
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [
					acmeProjectItem([statusValue("Backlog")]),
				]),
				FieldCatalog: catalog,
				BoardItems: page([]),
			},
		});

		const first = await call("get_item", { item: "evil/x#1", role: "watson" });
		const second = await call("get_item", { item: "evil/x#1", role: "watson" });
		const operator = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});
		const listed = await call("list_items", { role: "watson" });

		expect([first.isError, second.isError]).toEqual([true, true]);
		expect(operator.json()).toMatchObject({
			found: true,
			item: { key: "acme/api#7", board: { owner: "acme", number: 4 } },
		});
		expect(listed.json()).toEqual({
			boards: [{ owner: "acme", number: 4 }],
			items: [],
		});
		expect(
			calls.filter((entry) => entry.path === settingsRoute("evil").slice(4)),
		).toHaveLength(2);
	});
});

describe("resolving an item", () => {
	it("reports a repo on no configured board as a normal answer", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("get_item", {
			item: "acme/other#1",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			found: false,
			reason: "repo_not_on_board",
			item: "acme/other#1",
			message: "acme/other is on no configured board",
		});
		expect(calls.some((entry) => entry.operation !== undefined)).toBe(false);
	});

	it("reports a repo whose owner has no settings as on no board", async () => {
		fake();

		const result = await call("get_item", {
			item: "nobody/x#1",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			found: false,
			reason: "repo_not_on_board",
		});
	});

	it("reports an item on another project only as not on its board", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [
					{
						id: "PVTI_x",
						project: { id: "PVT_9", number: 9, owner: { login: "acme" } },
						fieldValues: { nodes: [] },
					},
					{
						id: "PVTI_y",
						project: { id: "PVT_4", number: 4, owner: { login: "globex" } },
						fieldValues: { nodes: [] },
					},
				]),
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			found: false,
			reason: "not_on_board",
			item: "acme/api#7",
			board: { owner: "acme", number: 4 },
			message: "acme/api#7 is not on the board acme#4",
		});
	});

	it("refuses to guess when the item is on more projects than one answer lists", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [], 60),
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/api#7 is on more projects than one answer lists, so its place on acme#4 is unknown",
		);
	});

	it("reports a number with no issue or pull request as a normal answer", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: {
					status: 200,
					body: {
						data: { repository: { issueOrPullRequest: null } },
						errors: [
							{
								type: "NOT_FOUND",
								message:
									"Could not resolve to an issue or pull request with the number of 99.",
							},
						],
					},
				},
			},
		});

		const result = await call("get_item", {
			item: "acme/api#99",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			found: false,
			reason: "no_such_item",
			message: "acme/api has no issue or pull request #99",
		});
	});

	it("passes on a GraphQL failure that is not a not-found", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: {
					status: 200,
					body: {
						data: null,
						errors: [
							{ type: "NOT_FOUND", message: "Could not resolve." },
							{ type: "FORBIDDEN", message: "Resource not accessible." },
						],
					},
				},
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GraphQL request failed: Could not resolve.; Resource not accessible.",
		);
	});

	it.each(["acme/api", "acme/api#0", "acme#1", "acme/../x#1", "a/b/c#1"])(
		"refuses the malformed item key %s",
		async (item) => {
			fake();

			const result = await call("get_item", { item, role: "watson" });

			expect(result.isError).toBe(true);
			expect(result.text).toBe("an item is named as owner/repo#number");
		},
	);

	it("refuses a role the settings do not define", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "moriarty",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe("no role is named moriarty");
	});
});

describe("get_item", () => {
	const values = [
		statusValue("In progress"),
		{
			__typename: "ProjectV2ItemFieldNumberValue",
			number: 8,
			field: { name: "Priority" },
		},
		{
			__typename: "ProjectV2ItemFieldTextValue",
			text: "watson",
			field: { name: "Claimed by" },
		},
		{
			__typename: "ProjectV2ItemFieldDateValue",
			date: "2026-12-01",
			field: { name: "Due" },
		},
		{
			__typename: "ProjectV2ItemFieldIterationValue",
			title: "Sprint 1",
			iterationId: "it1",
			startDate: "2026-11-02",
			field: { name: "Sprint" },
		},
		{ __typename: "ProjectV2ItemFieldLabelValue" },
		{
			__typename: "ProjectV2ItemFieldTextValue",
			text: null,
			field: { name: "Claimed at" },
		},
	];

	function routes(blockers?: Reply | Route) {
		return {
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7, { labels: ["bug"] }), [
					acmeProjectItem(values),
				]),
				FieldCatalog: catalog,
				...(blockers === undefined ? {} : { Blockers: blockers }),
			},
		};
	}

	it("returns the item, its field values and the board's field catalog", async () => {
		const { calls } = fake(routes());

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.json()).toEqual({
			found: true,
			item: {
				key: "acme/api#7",
				repo: "acme/api",
				number: 7,
				kind: "issue",
				title: "Item 7",
				url: "https://github.com/acme/api/issues/7",
				state: "OPEN",
				status: "In progress",
				logical_state: "development",
				labels: ["bug"],
				assignees: ["jdoe"],
				created_at: "2026-11-01T00:00:00Z",
				updated_at: "2026-11-20T00:00:00Z",
				board: { owner: "acme", number: 4 },
				item_id: "PVTI_7",
				content_id: "I_acme/api_7",
			},
			fields: [
				{
					field: "Status",
					type: "SINGLE_SELECT",
					value: "In progress",
					option_id: "opt-In progress",
				},
				{ field: "Priority", type: "NUMBER", value: 8 },
				{ field: "Claimed by", type: "TEXT", value: "watson" },
				{ field: "Due", type: "DATE", value: "2026-12-01" },
				{
					field: "Sprint",
					type: "ITERATION",
					value: "Sprint 1",
					iteration_id: "it1",
					start_date: "2026-11-02",
				},
			],
			field_catalog: [
				{ id: "F_title", name: "Title", type: "TITLE" },
				{
					id: "F_status",
					name: "Status",
					type: "SINGLE_SELECT",
					options: [
						{ id: "opt-Backlog", name: "Backlog" },
						{ id: "opt-In progress", name: "In progress" },
					],
				},
				{
					id: "F_sprint",
					name: "Sprint",
					type: "ITERATION",
					iterations: [
						{
							id: "it1",
							title: "Sprint 1",
							start_date: "2026-11-02",
							duration: 14,
						},
					],
				},
			],
		});
		expect(
			calls
				.filter((entry) => entry.operation !== undefined)
				.map((entry) => [entry.operation, entry.variables]),
		).toEqual([
			["ResolveItem", { owner: "acme", name: "api", number: 7 }],
			["FieldCatalog", { project: "PVT_acme4" }],
		]);
		expectNoSecret(result.text);
	});

	const blockedBy = (
		nodes: { number: number; state: string }[],
		totalCount = nodes.length,
	): Reply => ({
		status: 200,
		body: {
			data: {
				node: {
					blockedBy: {
						totalCount,
						nodes: nodes.map((node) => ({
							...node,
							title: `Blocker ${node.number}`,
							url: `https://github.com/acme/api/issues/${node.number}`,
							repository: { nameWithOwner: "acme/api" },
						})),
					},
				},
			},
		},
	});

	it("adds blockers on request, with an open blocker as true", async () => {
		const { calls } = fake(
			routes(
				blockedBy([
					{ number: 2, state: "CLOSED" },
					{ number: 3, state: "OPEN" },
				]),
			),
		);

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			has_open_blockers: true,
			blocked_by: [
				{
					item: "acme/api#2",
					title: "Blocker 2",
					url: "https://github.com/acme/api/issues/2",
					state: "CLOSED",
				},
				{ item: "acme/api#3", state: "OPEN" },
			],
		});
		expect(result.json()).not.toHaveProperty("blockers_error");
		expect(
			calls.find((entry) => entry.operation === "Blockers")?.variables,
		).toEqual({ id: "I_acme/api_7" });
	});

	it("reports closed blockers, all listed, as false", async () => {
		fake(routes(blockedBy([{ number: 2, state: "CLOSED" }])));

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json().has_open_blockers).toBe(false);
	});

	it("reports closed blockers as null when more exist than were listed", async () => {
		fake(routes(blockedBy([{ number: 2, state: "CLOSED" }], 51)));

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			has_open_blockers: null,
			blocked_by: [{ item: "acme/api#2" }],
		});
	});

	it("reports blockers as null, never false, when GitHub cannot list them", async () => {
		fake(
			routes({
				status: 200,
				body: { errors: [{ message: "Something went wrong" }] },
			}),
		);

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			found: true,
			blocked_by: null,
			has_open_blockers: null,
			blockers_error: "GraphQL request failed: Something went wrong",
		});
	});

	it("reports a pull request's blockers as null without asking", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 8, { kind: "PullRequest" }), [
					acmeProjectItem([]),
				]),
				FieldCatalog: catalog,
			},
		});

		const result = await call("get_item", {
			item: "acme/api#8",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			item: { kind: "pull_request", status: null, logical_state: null },
			blocked_by: null,
			has_open_blockers: null,
			blockers_error: "only an issue has blockers",
		});
		expect(calls.some((entry) => entry.operation === "Blockers")).toBe(false);
	});

	it("adds no blocker keys and makes no blocker call without the flag", async () => {
		const { calls } = fake(routes(blockedBy([{ number: 3, state: "OPEN" }])));

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.json()).not.toHaveProperty("blocked_by");
		expect(result.json()).not.toHaveProperty("has_open_blockers");
		expect(calls.some((entry) => entry.operation === "Blockers")).toBe(false);
	});
});

describe("list_items", () => {
	const acmeItems: Route = (entry) =>
		entry.variables?.after === null
			? page(
					[
						{
							id: "a1",
							status: "In progress",
							content: issue("acme/api", 1, {
								created: "2026-11-01T00:00:00Z",
								labels: ["Bug"],
							}),
						},
						{
							id: "a2",
							status: "In review",
							content: issue("acme/web", 2, {
								kind: "PullRequest",
								created: "2026-11-05T00:00:00Z",
							}),
						},
						{
							id: "a3",
							status: "Backlog",
							content: { __typename: "DraftIssue" },
						},
						{
							id: "a4",
							status: "In progress",
							content: issue("acme/elsewhere", 4),
						},
					],
					"cursor-1",
				)
			: page([
					{
						id: "a5",
						status: null,
						content: issue("acme/api", 5, {
							created: "2026-11-03T00:00:00Z",
							labels: ["chore"],
						}),
					},
					{
						id: "a6",
						status: "backlog",
						content: issue("acme/api", 6, { created: "2026-11-02T00:00:00Z" }),
					},
					{ id: "a7", status: "Backlog", content: null },
				]);

	const globexItems = page([
		{
			id: "g1",
			status: "Doing",
			content: issue("globex/portal", 10, {
				created: "2026-11-04T00:00:00Z",
				labels: ["bug"],
			}),
		},
		{
			id: "g2",
			status: "Code review",
			content: issue("globex/portal", 11, { created: "2026-11-06T00:00:00Z" }),
		},
	]);

	function routes() {
		return {
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
			},
			graphql: {
				BoardItems: (entry: Call) =>
					entry.variables?.owner === "acme" ? acmeItems(entry) : globexItems,
			},
		};
	}

	async function list(args: Record<string, unknown>) {
		const result = await call("list_items", { role: "watson", ...args });
		expect(result.isError, result.text).toBe(false);
		return result.json() as { items: { key: string }[] };
	}

	const keys = (listed: { items: { key: string }[] }) =>
		listed.items.map((item) => item.key);

	it("lists a logical state across boards with their own column names", async () => {
		const { calls } = fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		const listed = await list({ states: ["development"] });

		expect(keys(listed)).toEqual(["globex/portal#10", "acme/api#1"]);
		expect(listed.items[0]).toMatchObject({
			status: "Doing",
			logical_state: "development",
			board: { owner: "globex", number: 12 },
		});
		expect(
			calls
				.filter((entry) => entry.operation === "BoardItems")
				.map((entry) => [entry.auth, entry.variables]),
		).toEqual(
			expect.arrayContaining([
				[buildToken, { owner: "acme", number: 4, after: null }],
				[buildToken, { owner: "acme", number: 4, after: "cursor-1" }],
				[buildToken, { owner: "globex", number: 12, after: null }],
			]),
		);
	});

	it("lists a role's lane, the states its transitions start from", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ lane: "holmes" }))).toEqual([
			"globex/portal#11",
			"acme/web#2",
		]);
		expect(keys(await list({ lane: "watson" }))).toEqual([
			"globex/portal#10",
			"acme/api#6",
			"acme/api#1",
		]);
	});

	it("matches status columns in any case, and null as no status", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ status: ["BACKLOG", null] }))).toEqual([
			"acme/api#5",
			"acme/api#6",
		]);
	});

	it("keeps items with any of the labels, in any case", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ labels: ["BUG", "chore"] }))).toEqual([
			"globex/portal#10",
			"acme/api#5",
			"acme/api#1",
		]);
	});

	it("lists oldest first on request, up to the limit", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ order: "oldest", limit: 3 }))).toEqual([
			"acme/api#1",
			"acme/api#6",
			"acme/api#5",
		]);
	});

	it("keeps an owner's boards only, loading that owner's settings", async () => {
		fake(routes());

		const globex = await call("list_items", {
			role: "watson",
			owner: "globex",
		});
		const acme = await call("list_items", { role: "watson", owner: "acme" });
		const nobody = await call("list_items", {
			role: "watson",
			owner: "nobody",
		});

		expect(globex.json().boards).toEqual([{ owner: "globex", number: 12 }]);
		expect(keys(globex.json())).toEqual([
			"globex/portal#11",
			"globex/portal#10",
		]);
		expect(acme.json().boards).toEqual([{ owner: "acme", number: 4 }]);
		expect(keys(acme.json())).toEqual([
			"acme/web#2",
			"acme/api#5",
			"acme/api#6",
			"acme/api#1",
		]);
		expect(nobody.json()).toEqual({ boards: [], items: [] });
	});

	it.each([
		[{ states: ["shipping"] }, "no configured board maps the state shipping"],
		[{ lane: "moriarty" }, "no configured board has a role named moriarty"],
	])("refuses %j", async (args, message) => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		const result = await call("list_items", { role: "watson", ...args });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(message);
	});

	it("refuses a limit above 100", async () => {
		fake();

		const result = await call("list_items", { role: "watson", limit: 101 });

		expect(result.isError).toBe(true);
	});

	it("refuses a board GitHub does not show the role", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				BoardItems: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: null } } },
				},
			},
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no project acme#4 that build-token can read",
		);
	});
});

describe("board read guards", () => {
	function acmeWith(graphql: Record<string, Reply | Route>) {
		return fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql,
		});
	}

	const boardCalls = (calls: Call[]) =>
		calls.filter((entry) => entry.operation === "BoardItems");

	it("refuses a page cursor that does not advance", async () => {
		const { calls } = acmeWith({ BoardItems: page([], "cursor-1") });

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub's board items answer repeats a page cursor",
		);
		expect(boardCalls(calls)).toHaveLength(2);
	});

	it("stops after 50 pages with a clear error", async () => {
		let served = 0;
		const { calls } = acmeWith({
			BoardItems: () => {
				served += 1;
				return page([], `cursor-${served}`);
			},
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the board acme#4 has more than 5000 items, more than one list reads",
		);
		expect(boardCalls(calls)).toHaveLength(50);
		expect(boardCalls(calls).at(-1)?.variables).toEqual({
			owner: "acme",
			number: 4,
			after: "cursor-49",
		});
	});

	it("refuses a next page with no cursor", async () => {
		acmeWith({ BoardItems: page([], null, true) });

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("GitHub's board items answer has no next page");
	});

	it("refuses an item with more labels than one answer lists", async () => {
		acmeWith({
			BoardItems: page([
				{
					id: "a1",
					status: "Backlog",
					content: issue("acme/api", 1, { labels: ["bug"], labelCount: 101 }),
				},
			]),
		});

		const result = await call("list_items", { role: "watson", labels: ["x"] });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/api#1 has more labels than one answer lists",
		);
	});

	it("refuses an answer that does not match, without repeating it", async () => {
		const payload = `ghp_${"P0".repeat(18)}`;
		acmeWith({
			BoardItems: {
				status: 200,
				body: {
					data: {
						repositoryOwner: { projectV2: { items: { nodes: payload } } },
					},
				},
			},
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("GitHub's board items answer is not usable");
		expect(result.text).not.toContain(payload);
	});

	const found = {
		ResolveItem: resolved(issue("acme/api", 7), [acmeProjectItem([])]),
	};

	it("refuses a field catalog with more fields than one answer lists", async () => {
		acmeWith({
			...found,
			FieldCatalog: {
				status: 200,
				body: { data: { node: { fields: { totalCount: 101, nodes: [] } } } },
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe("the board has more fields than one answer lists");
	});

	it("refuses a field catalog answer with no project", async () => {
		acmeWith({
			...found,
			FieldCatalog: { status: 200, body: { data: { node: null } } },
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe("GitHub's field catalog answer names no project");
	});

	it("reports blockers as null when the blockers answer names no issue", async () => {
		acmeWith({
			...found,
			FieldCatalog: catalog,
			Blockers: { status: 200, body: { data: { node: null } } },
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			found: true,
			blocked_by: null,
			has_open_blockers: null,
			blockers_error: "GitHub's blockers answer names no issue",
		});
	});
});

describe("describe_board", () => {
	const userRoute: Route = (entry) =>
		entry.auth === buildToken
			? { status: 200, body: { login: "jdoe" } }
			: entry.auth === reviewToken
				? { status: 200, body: { login: "jdoe-review" } }
				: { status: 401, body: { message: "Bad credentials" } };

	it("describes each board's roles, identities, logins, columns and claim fields", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				"GET /user": userRoute,
			},
		});

		const result = await call("describe_board");

		expect(result.json()).toEqual({
			boards: [
				{
					owner: "acme",
					owner_type: "organization",
					number: 4,
					settings: "acme/.github/.workbench-board.yml",
					repos: ["acme/api", "acme/web"],
					states: {
						triage: "Inbox",
						backlog: "Backlog",
						development: "In progress",
						review: "In review",
						done: "Done",
					},
					claim_fields: { by: "Claimed by", at: "Claimed at" },
					stale_claim_minutes: 240,
					roles: [
						{
							name: "lestrade",
							kind: "triage",
							lane: ["triage"],
							transitions: [{ from: "triage", to: "backlog" }],
							identity: "build-token",
							mode: "token",
							login: "jdoe",
						},
						{
							name: "watson",
							kind: "build",
							lane: ["backlog", "development"],
							transitions: [
								{ from: "backlog", to: "development" },
								{ from: "development", to: "review" },
							],
							identity: "build-token",
							mode: "token",
							login: "jdoe",
						},
						{
							name: "holmes",
							kind: "review",
							lane: ["review"],
							transitions: [
								{ from: "review", to: "done" },
								{ from: "review", to: "development" },
							],
							identity: "review-token",
							mode: "token",
							login: "jdoe-review",
						},
					],
				},
			],
		});
		expectNoSecret(result.text);
	});

	it("names an App's bot login, and a role it cannot resolve, without secrets", async () => {
		const { generateKeyPairSync } = await import("node:crypto");
		const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
			.privateKey.export({ type: "pkcs1", format: "pem" })
			.toString();
		const appSettings = settingsFile(acmeBoard)
			.replace(
				"identities:",
				`identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: build-app
      env: BUILD_APP_KEY
  lone-app:
    mode: app
    appId: 1009
    privateKey:
      keychain:
        service: workbench-board
        account: lone-app
      env: LONE_APP_KEY`,
			)
			.replace(
				"kind: build\n    identity: build-token",
				"kind: build\n    identity: build-app\n    fallback: build-token",
			)
			.replace(
				"kind: triage\n    identity: build-token",
				"kind: triage\n    identity: lone-app",
			);
		const installationToken = `ghs_${"I1".repeat(18)}`;
		fake({
			env: {
				...ciEnv,
				BUILD_APP_KEY: pem,
				LONE_APP_KEY: pem,
				WORKBENCH_BOARD_OWNERS: "acme",
			},
			rest: {
				[settingsRoute("acme")]: contents(appSettings),
				"GET /user": userRoute,
				"GET /orgs/acme/installation": (entry) =>
					entry.auth?.split(".").length === 3 &&
					JSON.parse(
						Buffer.from(entry.auth.split(".")[1] ?? "", "base64url").toString(),
					).iss === 1002
						? { status: 200, body: { id: 42 } }
						: { status: 404, body: { message: "Not Found" } },
				"POST /app/installations/42/access_tokens": {
					status: 201,
					body: {
						token: installationToken,
						expires_at: new Date(Date.now() + 3_600_000).toISOString(),
					},
				},
				"GET /app": { status: 200, body: { slug: "acme-build" } },
			},
		});

		const result = await call("describe_board", { owner: "acme" });

		const described = result.json().boards[0].roles;
		expect(described).toEqual([
			expect.objectContaining({
				name: "lestrade",
				identity: null,
				mode: null,
				login: null,
				error:
					"lestrade: the App of lone-app is not installed for acme, and the role names no token fallback",
			}),
			expect.objectContaining({
				name: "watson",
				identity: "build-app",
				mode: "app",
				login: "acme-build[bot]",
			}),
			expect.objectContaining({ name: "holmes", login: "jdoe-review" }),
		]);
		expectNoSecret(result.text);
		expect(result.text).not.toContain(installationToken);
		expect(result.text).not.toContain(pem.split("\n")[1]);
	});

	it("tells whether a board serves a repository", async () => {
		fake({
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				"GET /user": userRoute,
			},
		});

		const governed = await call("describe_board", { repo: "acme/web" });
		const ungoverned = await call("describe_board", { repo: "acme/other" });

		expect(governed.json()).toMatchObject({
			repo: "acme/web",
			governed: true,
			boards: [{ owner: "acme", number: 4 }],
		});
		expect(ungoverned.json()).toEqual({
			repo: "acme/other",
			governed: false,
			boards: [],
		});
	});

	it("refuses a malformed repository without a call", async () => {
		const { calls } = fake();

		const result = await call("describe_board", { repo: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("the repository is not owner/name");
		expect(calls).toEqual([]);
	});

	it("passes on settings that do not load", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents("boards: []\n") },
		});

		const result = await call("describe_board", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toMatch(
			/^acme\/\.github\/\.workbench-board\.yml is not valid settings:/,
		);
	});
});

describe("tool errors", () => {
	it("hide the message of an error the server does not know", async () => {
		const result = await answer(async () => {
			throw new Error(`boom ${buildToken}`);
		})({});

		expect(result).toEqual({
			content: [
				{ type: "text", text: "the tool stopped on an unexpected error" },
			],
			isError: true,
		});
	});
});
