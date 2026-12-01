import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { createBoardRegistry } from "./board/registry.js";
import { createGitHubClient } from "./github/client.js";
import { registerReadTools } from "./tools/read.js";

const { name, version } = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

export function createServer(): McpServer {
	const server = new McpServer(
		{ name, version },
		{ capabilities: { tools: {} } },
	);
	const client = createGitHubClient();
	registerReadTools(server, { client, registry: createBoardRegistry(client) });
	return server;
}
