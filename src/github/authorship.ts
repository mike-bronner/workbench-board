import { z } from "zod";
import { repo } from "../settings/schema.js";
import type { GitHubApi } from "./client.js";
import { GitHubError } from "./http.js";

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES";

const roleName = /^[a-z][a-z0-9-]{0,63}$/;
const claimPattern =
	/workbench-board\s*:\s*role\s*=\s*([^\s>]*?)(?=--!?>|[\s>]|$)/gi;
const markerPattern =
	/<!--\s*workbench-board\s*:\s*role\s*=\s*[a-z0-9-]*\s*-->/gi;

const pullAnswer = z.object({ user: z.object({ login: z.string().min(1) }) });

function suffix(role: string): string {
	return `\n\n<sub>Written by the ${role} role through workbench-board.</sub>\n<!-- workbench-board:role=${role} -->`;
}

export function markBody(role: string, body: string): string {
	if (!roleName.test(role)) {
		throw new GitHubError("the role name is not valid");
	}
	for (const [, claimed = ""] of body.matchAll(claimPattern)) {
		if (claimed !== role) {
			throw new GitHubError(
				roleName.test(claimed)
					? `${role}: the body is already marked as written by the ${claimed} role`
					: `${role}: the body is already marked as written by another role`,
			);
		}
	}
	const own = suffix(role);
	const trimmed = body.trimEnd();
	const text = (trimmed.endsWith(own) ? trimmed.slice(0, -own.length) : trimmed)
		.replace(markerPattern, "")
		.trimEnd();
	if (text.match(claimPattern) !== null) {
		throw new GitHubError(
			`${role}: the body names its role outside a role marker`,
		);
	}
	return `${text}${own}`;
}

function target(repository: string, number: number): string {
	if (!repo.safeParse(repository).success) {
		throw new GitHubError("the repository is not owner/name");
	}
	if (!Number.isSafeInteger(number) || number < 1) {
		throw new GitHubError("the number is not a positive whole number");
	}
	return `/repos/${repository}`;
}

export async function postComment(
	github: GitHubApi,
	role: string,
	repository: string,
	number: number,
	body: string,
): Promise<unknown> {
	const path = `${target(repository, number)}/issues/${number}/comments`;
	return github.rest("POST", path, { body: markBody(role, body) });
}

export async function submitReview(
	github: GitHubApi,
	role: string,
	repository: string,
	number: number,
	event: ReviewEvent,
	body: string,
): Promise<unknown> {
	if (event !== "APPROVE" && event !== "REQUEST_CHANGES") {
		throw new GitHubError(
			"the review event must be APPROVE or REQUEST_CHANGES",
		);
	}
	const path = `${target(repository, number)}/pulls/${number}`;
	const marked = markBody(role, body);
	const pull = pullAnswer.safeParse(await github.rest("GET", path));
	if (!pull.success) {
		throw new GitHubError(
			`${repository}#${number}: GitHub's pull request answer names no author`,
		);
	}
	const author = pull.data.user.login;
	const acting = await github.login();
	if (acting.toLowerCase() === author.toLowerCase()) {
		throw new GitHubError(
			`${role}: ${acting} wrote ${repository}#${number}, and GitHub lets no author approve or request changes on their own pull request. Review it as a role with another identity.`,
		);
	}
	return github.rest("POST", `${path}/reviews`, { event, body: marked });
}
