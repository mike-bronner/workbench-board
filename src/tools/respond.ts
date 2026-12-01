import type { CallToolResult } from "@modelcontextprotocol/server";
import { BoardError } from "../board/model.js";
import { CredentialError } from "../github/credentials.js";
import { GitHubError } from "../github/http.js";
import { SettingsError } from "../settings/load.js";

export function safeMessage(error: unknown): string {
	if (error instanceof CredentialError) {
		return error.role === undefined
			? `the credentials of ${error.identity} are not available`
			: `the identity of the ${error.role} role is not available`;
	}
	return error instanceof GitHubError ||
		error instanceof SettingsError ||
		error instanceof BoardError
		? error.message
		: "the tool stopped on an unexpected error";
}

export function answer<A>(
	handler: (args: A) => Promise<unknown>,
): (args: A) => Promise<CallToolResult> {
	return async (args) => {
		try {
			return {
				content: [
					{ type: "text", text: JSON.stringify(await handler(args), null, 2) },
				],
			};
		} catch (error) {
			return {
				content: [{ type: "text", text: safeMessage(error) }],
				isError: true,
			};
		}
	};
}
