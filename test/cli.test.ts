import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
	name: string;
	version: string;
	private?: boolean;
	bin: Record<string, string>;
	scripts: Record<string, string>;
};
const cli = fileURLToPath(new URL(pkg.bin[pkg.name] ?? "", root));

const tools = [
	"add_blocked_by",
	"add_comment",
	"check_chores",
	"check_setup",
	"claim_item",
	"close_as_duplicate",
	"create_issue",
	"describe_board",
	"get_item",
	"list_boards",
	"list_items",
	"move_item",
	"next_items",
	"open_chores_pr",
	"open_settings_pr",
	"propose_settings",
	"release_item",
	"set_acceptance_criteria",
	"setup_board",
	"submit_review",
	"tick_acceptance_criteria",
	"update_fields",
];
const toolNames = (listed: { tools: { name: string }[] }) =>
	listed.tools.map((tool) => tool.name).sort();

let client: Client | undefined;

afterEach(async () => {
	await client?.close();
	client = undefined;
});

async function connect(
	options: ConstructorParameters<typeof Client>[1],
	command: ConstructorParameters<typeof StdioClientTransport>[0] = {
		command: process.execPath,
		args: [cli],
	},
) {
	client = new Client({ name: "cli-test", version: "0.0.0" }, options);
	await client.connect(new StdioClientTransport(command));
	return client;
}

describe("workbench-board CLI over stdio", () => {
	it("completes the legacy initialize handshake and lists tools", async () => {
		const connected = await connect({ versionNegotiation: { mode: "legacy" } });

		expect(connected.getServerVersion()).toMatchObject({
			name: pkg.name,
			version: pkg.version,
		});
		expect(connected.getServerCapabilities()?.tools).toBeDefined();
		expect(toolNames(await connected.listTools())).toEqual(tools);
	});

	it("serves the setup prompt from the README beside the built CLI", async () => {
		const connected = await connect({ versionNegotiation: { mode: "legacy" } });

		expect(connected.getServerCapabilities()?.prompts).toBeDefined();
		expect((await connected.listPrompts()).prompts).toMatchObject([
			{ name: "setup", arguments: [{ name: "owner", required: false }] },
		]);
		const prompt = await connected.getPrompt({
			name: "setup",
			arguments: { owner: "acme" },
		});
		const [message] = prompt.messages;
		const readme = readFileSync(new URL("README.md", root), "utf8");
		const steps = readme.slice(
			readme.indexOf("### Onboarding steps"),
			readme.indexOf("\n## Run the server locally"),
		);

		if (message === undefined) throw new Error("no message");
		expect(message.role).toBe("user");
		expect(message.content).toMatchObject({ type: "text" });
		expect(steps.length).toBeGreaterThan(1000);
		expect((message.content as { text: string }).text).toContain(steps.trim());
	});

	it("completes the 2026-07-28 handshake and lists tools", async () => {
		const connected = await connect({
			versionNegotiation: { mode: { pin: "2026-07-28" } },
		});

		expect(connected.getNegotiatedProtocolVersion()).toBe("2026-07-28");
		expect(connected.getServerVersion()).toMatchObject({
			name: pkg.name,
			version: pkg.version,
		});
		expect(toolNames(await connected.listTools())).toEqual(tools);
	});
});

describe("workbench-board package", () => {
	it.skipIf(process.platform === "win32")(
		"runs the built CLI as its own executable",
		async () => {
			expect(statSync(cli).mode & 0o111).toBe(0o111);

			const connected = await connect(
				{ versionNegotiation: { mode: "legacy" } },
				{
					command: cli,
					args: [],
					env: { PATH: dirname(process.execPath) },
				},
			);

			expect(toolNames(await connected.listTools())).toEqual(tools);
		},
	);

	it("builds in prepare, so an install from a git ref has the CLI", () => {
		expect(pkg.scripts.prepare).toBe("npm run build");
		expect(pkg.scripts.postbuild).toContain("chmodSync('dist/cli.js', 0o755)");
	});

	it("is private, so npm refuses to publish it", () => {
		expect(pkg.private).toBe(true);
	});
});

describe("workbench-board init", () => {
	it("refuses in CI before it creates anything", async () => {
		const result = await new Promise<{ code: number | null; stderr: string }>(
			(resolve) => {
				execFile(
					process.execPath,
					[cli, "init", "build", "--org", "acme"],
					{ env: { PATH: process.env.PATH, CI: "true" } },
					(error, _stdout, stderr) =>
						resolve({
							code: error === null ? 0 : (error.code as number),
							stderr,
						}),
				);
			},
		);

		expect(result).toEqual({
			code: 1,
			stderr:
				"workbench-board init: init creates a GitHub App in your browser, so it does not run in CI.\n",
		});
	});

	it("prints a usage that runs the CLI from a pinned GitHub ref", async () => {
		const result = await new Promise<{ code: number | null; stderr: string }>(
			(resolve) => {
				execFile(
					process.execPath,
					[cli, "init", "review"],
					{ env: { PATH: process.env.PATH } },
					(error, _stdout, stderr) =>
						resolve({
							code: error === null ? 0 : (error.code as number),
							stderr,
						}),
				);
			},
		);

		expect(result).toEqual({
			code: 1,
			stderr:
				"workbench-board init: name the organization with --org. Usage: npx -y github:mike-bronner/workbench-board#<tag> init <build|review> --org <organization> [--name <App name>] [--secret-org-repos <repo,...>] [--secret-repos <repo,...>].\n",
		});
	});
});

describe("workbench-board check-key", () => {
	const checkKey = (args: string[]) =>
		new Promise<{ code: number | null; stdout: string; stderr: string }>(
			(resolve) => {
				execFile(
					process.execPath,
					[cli, "check-key", ...args],
					{ env: { PATH: "/nonexistent/workbench-board-tests" } },
					(error, stdout, stderr) =>
						resolve({
							code: error === null ? 0 : (error.code as number),
							stdout,
							stderr,
						}),
				);
			},
		);

	it("forwards its arguments, so valid ones reach the Keychain read", async () => {
		expect(
			await checkKey(["--owner", "AcMe", "--account", "acme/review-app"]),
		).toEqual({
			code: 1,
			stdout: "",
			stderr:
				'workbench-board check-key: the macOS Keychain is not available on this machine, so the Keychain entry with service "workbench-board" and account "acme/review-app" could not be checked. Run check-key on the Mac that holds the App\'s key. Set no Actions secret from it until check-key passes.\n',
		});
	});
});
