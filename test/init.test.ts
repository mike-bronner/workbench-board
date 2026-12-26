import { execFile } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { init } from "../src/init/command.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const hex = Buffer.from(pem, "utf8").toString("hex");
const keyParts = [pem.split("\n")[1] ?? "", hex.slice(0, 64), hex.slice(-64)];

type ExecFileCallback = (error: unknown, stdout: string) => void;
const execFileMock = vi.mocked(
	execFile as unknown as (
		command: string,
		args: string[],
		options: object,
		callback: ExecFileCallback,
	) => unknown,
);

interface Run {
	command: string;
	args: string[];
	input?: string;
}

interface Call {
	method: string;
	path: string;
	url: string;
	auth: string | undefined;
	body: unknown;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply;
type Failure = { code: string | number };

const conversion = (overrides: Record<string, unknown> = {}): Reply => ({
	status: 201,
	body: {
		id: 42,
		slug: "acme-workbench-build",
		pem,
		owner: { login: "acme" },
		client_id: "Iv1.0000",
		client_secret: "client-secret-value",
		webhook_secret: null,
		...overrides,
	},
});

const installationRoute =
	(appId = 42, account = "acme"): Route =>
	(call) => {
		const [header = "", payload = "", signature = ""] = (call.auth ?? "").split(
			".",
		);
		const signed = verify(
			"sha256",
			Buffer.from(`${header}.${payload}`),
			keys.publicKey,
			Buffer.from(signature, "base64url"),
		);
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
		if (!signed || claims.iss !== 42) return { status: 401 };
		return {
			status: 200,
			body: { id: 77, app_id: appId, account: { login: account } },
		};
	};

const defaultRoutes: Record<string, Route | Reply> = {
	"POST /app-manifests/the-code/conversions": conversion(),
	"GET /app/installations/77": installationRoute(),
};

const output: string[] = [];
const pages: string[] = [];

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	execFileMock.mockReset();
	output.length = 0;
	pages.length = 0;
});

function fake(
	options: {
		env?: Record<string, string>;
		keychain?: Record<string, string>;
		fail?: Record<string, Failure>;
		routes?: Record<string, Route | Reply>;
	} = {},
) {
	const runs: Run[] = [];
	const calls: Call[] = [];
	const opened: string[] = [];
	const keychain = new Map(Object.entries(options.keychain ?? {}));
	vi.stubEnv("CI", undefined);
	vi.stubEnv("GITHUB_ACTIONS", undefined);
	for (const [name, value] of Object.entries(options.env ?? {})) {
		vi.stubEnv(name, value);
	}
	for (const stream of [process.stdout, process.stderr]) {
		vi.spyOn(stream, "write").mockImplementation((chunk) => {
			output.push(String(chunk));
			return true;
		});
	}

	function answer(run: Run): string | Failure {
		const key = [run.command, ...run.args].join(" ");
		const failure = Object.entries(options.fail ?? {}).find(([prefix]) =>
			key.startsWith(prefix),
		)?.[1];
		if (failure !== undefined) return failure;
		const [first, , service, , account, last] = run.args;
		if (run.command === "open") {
			opened.push(run.args[0] ?? "");
			return "";
		}
		if (run.command === "security" && first === "-i") {
			const line =
				/^add-generic-password -s (\S+) -a (\S+) -w ([0-9a-f]+)\n$/.exec(
					run.input ?? "",
				);
			if (line === null) return { code: 1 };
			const entry = `${line[1]}/${line[2]}`;
			if (keychain.has(entry)) return { code: 45 };
			keychain.set(entry, line[3] ?? "");
			return "";
		}
		if (run.command === "security" && first === "find-generic-password") {
			const value = keychain.get(`${service}/${account}`);
			if (value === undefined) return { code: 44 };
			return last === "-w" ? `${value}\n` : 'keychain: "attributes"\n';
		}
		if (run.command === "gh") return "";
		return { code: "ENOENT" };
	}

	execFileMock.mockImplementation((command, args, _options, callback) => {
		const run: Run = { command, args };
		runs.push(run);
		queueMicrotask(() => {
			const result = answer(run);
			if (typeof result === "string") callback(null, result);
			else callback(Object.assign(new Error("failed"), result), "");
		});
		return {
			stdin: {
				on: () => {},
				end: (data: string) => {
					run.input = data;
				},
			},
		};
	});

	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			url: url.href,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			body: init?.body,
		};
		calls.push(call);
		const route = (options.routes ?? defaultRoutes)[
			`${call.method} ${call.path}`
		];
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

	return { runs, calls, opened, keychain };
}

function get(
	url: string,
	options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const sent = request(url, { ...options, agent: false }, (response) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => {
				body += chunk;
			});
			response.on("end", () => {
				pages.push(body);
				resolve({ status: response.statusCode ?? 0, body });
			});
		});
		sent.on("error", reject);
		sent.end();
	});
}

const fromHtml = (text: string) =>
	text.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));

async function openedAt(opened: string[], count: number): Promise<string> {
	await vi.waitFor(() => expect(opened.length).toBeGreaterThanOrEqual(count));
	return opened[count - 1] ?? "";
}

async function startPage(opened: string[]) {
	const start = await openedAt(opened, 1);
	const origin = new URL(start).origin;
	const { status, body } = await get(start);
	const action = new URL(
		fromHtml(/action="([^"]+)"/.exec(body)?.[1] ?? "about:blank"),
	);
	const manifest = JSON.parse(
		fromHtml(/name="manifest" value="([^"]+)"/.exec(body)?.[1] ?? "null"),
	);
	return {
		status,
		body,
		origin,
		action,
		manifest,
		state: action.searchParams.get("state") ?? "",
	};
}

async function create(opened: string[]) {
	const page = await startPage(opened);
	const answer = await get(
		`${page.origin}/created?code=the-code&state=${page.state}`,
	);
	return { ...page, answer };
}

function expectNoKey(
	runs: Run[],
	calls: Call[] = [],
	extra: string[] = [],
): void {
	const seen = [
		output.join(""),
		pages.join(""),
		...runs.map((run) => [run.command, ...run.args].join(" ")),
		...calls.map((call) => `${call.url} ${String(call.body ?? "")}`),
		...extra,
	].join("\n");
	for (const part of keyParts) expect(seen).not.toContain(part);
	expect(seen).not.toContain("BEGIN RSA PRIVATE KEY");
}

const printed = () => output.join("");

describe("init creates an App through the manifest flow", () => {
	it("posts the build manifest from a loopback page, stores the key and catches the install", async () => {
		const { runs, calls, opened, keychain } = fake();
		const result = init([
			"build",
			"--org",
			"acme",
			"--secret-org-repos",
			"api,web",
			"--secret-repos",
			"docs",
		]);

		const page = await create(opened);
		expect(page.status).toBe(200);
		expect(page.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(page.body).toContain('method="post"');
		expect(page.action.origin + page.action.pathname).toBe(
			"https://github.com/organizations/acme/settings/apps/new",
		);
		expect(page.state).toMatch(/^[0-9a-f]{64}$/);
		expect(page.manifest).toEqual({
			name: "acme workbench build",
			url: "https://github.com/acme",
			redirect_url: `${page.origin}/created`,
			setup_url: `${page.origin}/installed`,
			setup_on_update: false,
			public: false,
			default_permissions: {
				metadata: "read",
				contents: "read",
				issues: "write",
				organization_projects: "write",
				pull_requests: "write",
			},
			default_events: [],
		});
		expect(page.manifest).not.toHaveProperty("hook_attributes");
		expect(page.answer.status).toBe(200);

		const install = await openedAt(opened, 2);
		expect(install).toBe(
			"https://github.com/apps/acme-workbench-build/installations/new",
		);
		const installed = await get(
			`${page.origin}/installed?installation_id=77&setup_action=install`,
		);
		expect(installed.status).toBe(200);
		expect(await result).toBe(0);

		expect(keychain.get("workbench-board/acme/build-app")).toBe(hex);
		const stored = runs.find((run) => run.args[0] === "-i");
		expect(stored?.command).toBe("security");
		expect(stored?.args).toEqual(["-i"]);
		expect(stored?.input).toBe(
			`add-generic-password -s workbench-board -a acme/build-app -w ${hex}\n`,
		);
		const secrets = runs.filter((run) => run.args[0] === "secret");
		expect(secrets.map((run) => run.args)).toEqual([
			[
				"secret",
				"set",
				"BUILD_APP_KEY",
				"--org",
				"acme",
				"--visibility",
				"selected",
				"--repos",
				"api,web",
			],
			["secret", "set", "BUILD_APP_KEY", "--repo", "acme/docs"],
		]);
		for (const run of secrets) expect(run.input).toBe(pem);
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"POST /app-manifests/the-code/conversions",
			"GET /app/installations/77",
		]);
		expect(calls[0]?.auth).toBeUndefined();

		expect(printed()).toContain(
			"Created the GitHub App acme-workbench-build with App id 42.",
		);
		expect(printed()).toContain("Pass build_app_id 42 to propose_settings.");
		expect(printed()).toContain(
			'Stored the private key in the Keychain entry with service "workbench-board" and account "acme/build-app".',
		);
		expect(printed()).toContain(
			"Set the Actions secret BUILD_APP_KEY for the organization acme, for the repositories api, web.",
		);
		expect(printed()).toContain(
			"Set the Actions secret BUILD_APP_KEY for the repository acme/docs.",
		);
		expect(printed()).toContain(
			"Installed acme-workbench-build on acme with installation id 77.",
		);
		expect(printed()).not.toContain("client-secret-value");
		expectNoKey(runs, calls);

		await expect(get(`${page.origin}/`)).rejects.toMatchObject({
			code: "ECONNREFUSED",
		});
	});

	it("asks a review App for pull request writes and sets no Actions secret unless asked", async () => {
		const { runs, calls, opened, keychain } = fake({
			routes: {
				...defaultRoutes,
				"POST /app-manifests/the-code/conversions": conversion({
					slug: "acme-review",
				}),
			},
		});
		const result = init(["review", "--org", "acme", "--name", "Acme Holmes"]);

		const page = await create(opened);
		expect(page.manifest.name).toBe("Acme Holmes");
		expect(page.manifest.default_permissions).toEqual({
			metadata: "read",
			contents: "read",
			issues: "write",
			organization_projects: "write",
			pull_requests: "write",
		});
		await openedAt(opened, 2);
		await get(`${page.origin}/installed?installation_id=77`);
		expect(await result).toBe(0);

		expect(keychain.get("workbench-board/acme/review-app")).toBe(hex);
		expect(runs.some((run) => run.command === "gh")).toBe(false);
		expect(printed()).toContain(
			'No Actions secret was set. To set REVIEW_APP_KEY later without printing the key, replace <tag> with the workbench-board tag that ran this init and <owner>/<repo> with the repository, then run: npx -y "github:mike-bronner/workbench-board#<tag>" check-key --owner acme --account acme/review-app && security find-generic-password -s workbench-board -a acme/review-app -w | gh secret set REVIEW_APP_KEY --repo <owner>/<repo>',
		);
		expectNoKey(runs, calls);
	});

	it("stores the key in the organization's own entry when another organization's entry and the older shared entry exist", async () => {
		const { runs, calls, opened, keychain } = fake({
			keychain: {
				"workbench-board/build-app": "0a0a",
				"workbench-board/globex/build-app": "0b0b",
			},
		});
		const result = init(["build", "--org", "AcMe"]);

		const page = await create(opened);
		await openedAt(opened, 2);
		await get(`${page.origin}/installed?installation_id=77`);
		expect(await result).toBe(0);

		expect(keychain.get("workbench-board/acme/build-app")).toBe(hex);
		expect(keychain.get("workbench-board/build-app")).toBe("0a0a");
		expect(keychain.get("workbench-board/globex/build-app")).toBe("0b0b");
		expect(printed()).toContain(
			'No Actions secret was set. To set BUILD_APP_KEY later without printing the key, replace <tag> with the workbench-board tag that ran this init and <owner>/<repo> with the repository, then run: npx -y "github:mike-bronner/workbench-board#<tag>" check-key --owner AcMe --account acme/build-app && security find-generic-password -s workbench-board -a acme/build-app -w | gh secret set BUILD_APP_KEY --repo <owner>/<repo>',
		);
		expectNoKey(runs, calls);
	});

	it("prints each page's address when no browser opens", async () => {
		const { opened } = fake({ fail: { open: { code: "ENOENT" } } });
		const result = init(["build", "--org", "acme"]);

		await vi.waitFor(() => expect(printed()).toMatch(/Open http:\/\/127/));
		const start =
			/Open (http:\/\/127\.0\.0\.1:\d+\/) in your browser\./.exec(
				printed(),
			)?.[1] ?? "";
		const origin = new URL(start).origin;
		const body = (await get(start)).body;
		const state = /state=([0-9a-f]{64})/.exec(body)?.[1];
		await get(`${origin}/created?code=the-code&state=${state}`);
		await vi.waitFor(() =>
			expect(printed()).toContain(
				"Open https://github.com/apps/acme-workbench-build/installations/new in your browser.",
			),
		);
		await get(`${origin}/installed?installation_id=77`);

		expect(await result).toBe(0);
		expect(opened).toEqual([]);
	});
});

describe("the loopback listener", () => {
	it("refuses a malformed code before it takes the one callback", async () => {
		const { calls, opened } = fake();
		const result = init(["build", "--org", "acme"]);
		const page = await startPage(opened);

		const statuses = [];
		for (const code of ["a%20b", "a%2Fb", "..", "a".repeat(201)]) {
			statuses.push(
				(await get(`${page.origin}/created?code=${code}&state=${page.state}`))
					.status,
			);
		}
		expect(statuses).toEqual([400, 400, 400, 400]);
		expect(calls).toEqual([]);

		const accepted = await get(
			`${page.origin}/created?code=the-code&state=${page.state}`,
		);
		expect(accepted.status).toBe(200);
		await openedAt(opened, 2);
		await get(`${page.origin}/installed?installation_id=77`);
		expect(await result).toBe(0);
		expect(calls[0]?.path).toBe("/app-manifests/the-code/conversions");
	});

	it("refuses a missing or wrong state and accepts only one matching callback", async () => {
		const { runs, calls, opened, keychain } = fake();
		const result = init(["build", "--org", "acme"]);
		const page = await startPage(opened);

		const missing = await get(`${page.origin}/created?code=the-code`);
		const wrong = await get(
			`${page.origin}/created?code=the-code&state=${"f".repeat(64)}`,
		);
		const short = await get(
			`${page.origin}/created?code=the-code&state=${page.state.slice(1)}`,
		);
		expect([missing.status, wrong.status, short.status]).toEqual([
			400, 400, 400,
		]);
		expect(missing.body).toContain("does not match");
		expect(calls).toEqual([]);
		expect(keychain.size).toBe(0);

		const noCode = await get(`${page.origin}/created?state=${page.state}`);
		expect(noCode.status).toBe(400);
		expect(calls).toEqual([]);

		const accepted = await get(
			`${page.origin}/created?code=the-code&state=${page.state}`,
		);
		expect(accepted.status).toBe(200);
		const again = await get(
			`${page.origin}/created?code=the-code&state=${page.state}`,
		);
		expect(again.status).toBe(410);
		expect((await get(`${page.origin}/`)).status).toBe(410);
		expect(calls).toHaveLength(1);

		await openedAt(opened, 2);
		await get(`${page.origin}/installed?installation_id=77`);
		expect(await result).toBe(0);
		expectNoKey(runs, calls);
	});

	it("refuses a request on another host name or with another method", async () => {
		const { calls, opened } = fake();
		const result = init(["build", "--org", "acme"]);
		const page = await startPage(opened);
		const port = new URL(page.origin).port;

		const rebound = await get(
			`${page.origin}/created?code=the-code&state=${page.state}`,
			{ headers: { host: `localhost:${port}` } },
		);
		const posted = await get(
			`${page.origin}/created?code=the-code&state=${page.state}`,
			{ method: "POST" },
		);
		const unknown = await get(`${page.origin}/elsewhere`);
		expect([rebound.status, posted.status, unknown.status]).toEqual([
			421, 405, 404,
		]);
		expect(calls).toEqual([]);

		await get(`${page.origin}/created?code=the-code&state=${page.state}`);
		await openedAt(opened, 2);
		await get(`${page.origin}/installed?installation_id=77`);
		expect(await result).toBe(0);
	});

	it("refuses an installation id GitHub does not confirm for this App and owner", async () => {
		const { calls, opened } = fake({
			routes: {
				...defaultRoutes,
				"GET /app/installations/78": installationRoute(99),
				"GET /app/installations/79": installationRoute(42, "globex"),
			},
		});
		const result = init(["build", "--org", "acme"]);
		const page = await create(opened);
		await openedAt(opened, 2);

		const statuses = [];
		for (const id of ["abc", "0", "78", "79", "80"]) {
			statuses.push(
				(await get(`${page.origin}/installed?installation_id=${id}`)).status,
			);
		}
		expect(statuses).toEqual([400, 400, 400, 400, 400]);
		expect(
			(await get(`${page.origin}/installed?setup_action=install`)).status,
		).toBe(400);

		await get(`${page.origin}/installed?installation_id=77`);
		expect(await result).toBe(0);
		expect(
			calls.filter((call) => call.path.startsWith("/app/installations/")),
		).toHaveLength(4);
	});

	it("reports an install not seen in time and shuts down", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { runs, calls, opened } = fake();
		const result = init(["build", "--org", "acme"]);
		const page = await create(opened);
		await openedAt(opened, 2);

		await vi.advanceTimersByTimeAsync(15 * 60_000);
		expect(await result).toBe(1);
		expect(printed()).toContain("Created the GitHub App acme-workbench-build");
		expect(printed()).toContain(
			"The install was not seen within 15 minutes. Install the App at https://github.com/apps/acme-workbench-build/installations/new.",
		);
		await expect(get(`${page.origin}/`)).rejects.toMatchObject({
			code: "ECONNREFUSED",
		});
		expectNoKey(runs, calls);
	});

	it("gives up when no App is created in time", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { calls, opened } = fake();
		const result = init(["build", "--org", "acme"]);
		const page = await startPage(opened);

		await vi.advanceTimersByTimeAsync(15 * 60_000);
		expect(await result).toBe(1);
		expect(printed()).toContain(
			"workbench-board init: no App was created within 15 minutes. An App created on the GitHub page after this has no stored key, so delete it in the App settings of acme before you run init again.",
		);
		expect(calls).toEqual([]);
		await expect(get(`${page.origin}/`)).rejects.toMatchObject({
			code: "ECONNREFUSED",
		});
	});
});

describe("init refuses before it creates anything", () => {
	it.each([
		["CI", { CI: "true" }],
		["GitHub Actions", { GITHUB_ACTIONS: "true" }],
	])("refuses in %s", async (_, env) => {
		const { runs, calls } = fake({ env });

		expect(await init(["build", "--org", "acme"])).toBe(1);
		expect(printed()).toBe(
			"workbench-board init: init creates a GitHub App in your browser, so it does not run in CI.\n",
		);
		expect(runs).toEqual([]);
		expect(calls).toEqual([]);
	});

	it.each([
		[[]],
		[["deploy", "--org", "acme"]],
		[["build"]],
		[["build", "--org", "-acme"]],
		[["build", "--org", "acme", "--unknown"]],
		[["build", "review", "--org", "acme"]],
		[["build", "--org", "acme", "--name", " "]],
		[["build", "--org", "acme", "--secret-repos", "../x"]],
		[["build", "--org", "acme", "--secret-org-repos", "api,"]],
	])("refuses the arguments %j", async (args) => {
		const { runs, calls } = fake();

		expect(await init(args)).toBe(1);
		expect(printed()).toMatch(/^workbench-board init: /);
		expect(runs).toEqual([]);
		expect(calls).toEqual([]);
	});

	it.each([
		["a space", "ac me"],
		["a newline", "acme\nadd-generic-password"],
		["a trailing newline", "acme\n"],
		["a semicolon", "acme;id"],
		["command substitution", "$(id)"],
		["backticks", "`id`"],
		["a slash", "acme/build-app"],
	])(
		"refuses an organization name with %s before any Keychain call or page",
		async (_, org) => {
			const { runs, calls, opened } = fake();

			expect(await init(["build", "--org", org])).toBe(1);
			expect(printed()).toMatch(
				/^workbench-board init: name the organization with --org\. Usage: /,
			);
			expect(runs).toEqual([]);
			expect(calls).toEqual([]);
			expect(opened).toEqual([]);
		},
	);

	it("refuses when the Keychain already holds the App's entry", async () => {
		const { runs, opened } = fake({
			keychain: { "workbench-board/acme/build-app": "00ff" },
		});

		expect(await init(["build", "--org", "acme"])).toBe(1);
		expect(printed()).toContain(
			'the Keychain already holds an entry with service "workbench-board" and account "acme/build-app". Keep using its App, or delete the entry with security delete-generic-password -s workbench-board -a acme/build-app and run init again',
		);
		expect(printed()).not.toContain("00ff");
		expect(opened).toEqual([]);
		expect(runs.map((run) => run.args)).toEqual([
			[
				"find-generic-password",
				"-s",
				"workbench-board",
				"-a",
				"acme/build-app",
			],
		]);
	});

	it.each([
		[{ code: "ENOENT" }, "the macOS Keychain is not available on this machine"],
		[{ code: 51 }, "the Keychain could not be searched"],
	])("refuses when the Keychain answers %j", async (failure, message) => {
		const { opened } = fake({
			fail: { "security find-generic-password": failure },
		});

		expect(await init(["build", "--org", "acme"])).toBe(1);
		expect(printed()).toContain(message);
		expect(opened).toEqual([]);
	});

	it("refuses Actions targets when gh is not installed", async () => {
		const { opened } = fake({ fail: { gh: { code: "ENOENT" } } });

		expect(
			await init(["build", "--org", "acme", "--secret-repos", "api"]),
		).toBe(1);
		expect(printed()).toContain("the gh CLI is not installed");
		expect(opened).toEqual([]);
	});
});

describe("init after GitHub answers", () => {
	it.each([
		[{ status: 404, body: { message: "Not Found" } }, "failed with 404"],
		[conversion({ pem: "not a key" }), "holds no RSA private key"],
		[conversion({ id: "42" }), "is not a usable App"],
	])(
		"stores nothing when the conversion answers %j",
		async (reply, message) => {
			const { runs, opened, keychain } = fake({
				routes: { "POST /app-manifests/the-code/conversions": reply },
			});
			const result = init(["build", "--org", "acme"]);
			const page = await create(opened);

			expect(page.answer.status).toBe(502);
			expect(await result).toBe(1);
			expect(printed()).toContain(message);
			expect(keychain.size).toBe(0);
			expect(opened).toHaveLength(1);
			expectNoKey(runs);
		},
	);

	it("stores no key of an App created for another owner", async () => {
		const { runs, opened, keychain } = fake({
			routes: {
				"POST /app-manifests/the-code/conversions": conversion({
					owner: { login: "globex" },
				}),
			},
		});
		const result = init(["build", "--org", "acme"]);
		await create(opened);

		expect(await result).toBe(1);
		expect(printed()).toContain(
			"GitHub created the App acme-workbench-build for globex, not for acme. Its key was not stored.",
		);
		expect(keychain.size).toBe(0);
		expectNoKey(runs);
	});

	it.each([
		["the store fails", { "security -i": { code: 45 } }],
		[
			"the stored value does not read back",
			{
				"security find-generic-password -s workbench-board -a acme/build-app -w":
					{
						code: 44,
					},
			},
		],
	])("stops when %s", async (_, fail) => {
		const { runs, calls, opened } = fake({ fail });
		const result = init(["build", "--org", "acme", "--secret-repos", "api"]);
		await create(opened);

		expect(await result).toBe(1);
		expect(printed()).toContain(
			'the private key could not be stored in the Keychain entry with service "workbench-board" and account "acme/build-app". Delete the App acme-workbench-build in the App settings of acme, and run init again.',
		);
		expect(runs.some((run) => run.args[0] === "secret")).toBe(false);
		expect(opened).toHaveLength(1);
		expectNoKey(runs, calls);
	});

	it("reports an Actions secret gh could not set and still opens the install page", async () => {
		const { runs, calls, opened } = fake({
			fail: { "gh secret set BUILD_APP_KEY --repo acme/api": { code: 1 } },
		});
		const result = init([
			"build",
			"--org",
			"acme",
			"--secret-repos",
			"api,web",
		]);
		const page = await create(opened);
		await openedAt(opened, 2);
		await get(`${page.origin}/installed?installation_id=77`);

		expect(await result).toBe(1);
		expect(printed()).toContain(
			'The Actions secret BUILD_APP_KEY could not be set for the repository acme/api. To set it later without printing the key, replace <tag> with the workbench-board tag that ran this init, then run: npx -y "github:mike-bronner/workbench-board#<tag>" check-key --owner acme --account acme/build-app && security find-generic-password -s workbench-board -a acme/build-app -w | gh secret set BUILD_APP_KEY --repo acme/api',
		);
		expect(printed()).toContain(
			"Set the Actions secret BUILD_APP_KEY for the repository acme/web.",
		);
		expectNoKey(runs, calls);
	});
});
