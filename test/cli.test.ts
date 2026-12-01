import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
	name: string;
	version: string;
	bin: Record<string, string>;
};
const cli = fileURLToPath(new URL(pkg.bin[pkg.name] ?? "", root));

const tools = [
	"add_blocked_by",
	"add_comment",
	"check_setup",
	"claim_item",
	"close_as_duplicate",
	"create_issue",
	"describe_board",
	"get_item",
	"list_items",
	"move_item",
	"next_items",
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

async function connect(options: ConstructorParameters<typeof Client>[1]) {
	client = new Client({ name: "cli-test", version: "0.0.0" }, options);
	await client.connect(
		new StdioClientTransport({ command: process.execPath, args: [cli] }),
	);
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
