import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";

const { name, version } = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name: string; version: string };

export function createServer(): McpServer {
	return new McpServer({ name, version }, { capabilities: { tools: {} } });
}
