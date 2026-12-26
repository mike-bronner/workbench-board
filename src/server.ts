import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { createBoardRegistry } from "./board/registry.js";
import { createGitHubClient } from "./github/client.js";
import { registerSetupPrompt } from "./prompts/setup.js";
import { registerCriteriaTools } from "./tools/criteria.js";
import { registerIssueTools } from "./tools/issues.js";
import { registerPickTools } from "./tools/pick.js";
import { registerReadTools } from "./tools/read.js";
import { registerSettingsTools } from "./tools/settings.js";
import { registerSetupTools } from "./tools/setup.js";
import { registerWriteTools } from "./tools/write.js";

const { name, version } = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

export function createServer(): McpServer {
	const server = new McpServer(
		{ name, version },
		{ capabilities: { tools: {}, prompts: {} } },
	);
	const client = createGitHubClient();
	const context = { client, registry: createBoardRegistry(client) };
	registerReadTools(server, context);
	registerWriteTools(server, context);
	registerCriteriaTools(server, context);
	registerIssueTools(server, context);
	registerPickTools(server, context);
	registerSetupTools(server, context);
	registerSettingsTools(server, context);
	registerSetupPrompt(server);
	return server;
}
