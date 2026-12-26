import { createHash } from "node:crypto";
import { z } from "zod";
import { parsed } from "../board/items.js";
import { BoardError, same } from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import { settingsPath, settingsRepo } from "./load.js";
import type { Settings } from "./schema.js";

const repoAnswer = z.object({
	default_branch: z.string().min(1),
	permissions: z.object({ push: z.boolean() }).optional().catch(undefined),
});
const refAnswer = z.object({ object: z.object({ sha: z.string().min(1) }) });
const fileAnswer = z.object({
	type: z.literal("file"),
	sha: z.string().min(1),
	encoding: z.literal("base64"),
	content: z.string(),
});
const putAnswer = z.object({ content: z.object({ sha: z.string() }) });
const compareAnswer = z.object({ ahead_by: z.int() });
const pullAnswer = z.object({
	number: z.int().positive(),
	html_url: z.string(),
});

type Pull = z.output<typeof pullAnswer>;

const pullOf = ({ number, html_url }: Pull) => ({ number, url: html_url });

export async function unlessMissing<T>(
	read: () => Promise<T>,
	statuses = [404],
): Promise<T | null> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof GitHubError && statuses.includes(error.status ?? 0)) {
			return null;
		}
		throw error;
	}
}

function missingRepo(owner: string, identity: string, tool: string): string {
	return [
		`GitHub finds no ${settingsRepo} repository of ${owner} that ${identity} can read, so no pull request was opened.`,
		`This tool never creates that repository, because creating a repository for ${owner} is your decision.`,
		`To create it, run gh repo create ${owner}/${settingsRepo} --public --add-readme, or create a repository named ${settingsRepo} under ${owner} on GitHub with a README.`,
		"A public repository lets CI read the settings with the GitHub Actions token.",
		`Then run ${tool} again.`,
	].join(" ");
}

export const refPath = (ref: string) =>
	ref.split("/").map(encodeURIComponent).join("/");

interface FileProposal {
	text: string;
	title: string;
	body: string;
	branchReady?: boolean;
	refusedWrite?: (error: GitHubError) => Promise<Error | undefined>;
}

export async function fileBranch(
	github: GitHubApi,
	owner: string,
	path: string,
	branch: string,
	tool: string,
	kind: string,
) {
	const base = `/repos/${encodeURIComponent(owner)}/${settingsRepo}`;
	const repository = await unlessMissing(() => github.rest("GET", base));
	if (repository === null) {
		throw new BoardError(missingRepo(owner, github.identity, tool));
	}
	const { default_branch: main, permissions } = parsed(
		repoAnswer,
		repository,
		"repository",
	);
	const push = permissions?.push ?? null;
	if (same(branch, main)) {
		throw new BoardError(
			`the default branch of ${owner}/${settingsRepo} has the name of the ${kind} branch, so no pull request was opened`,
		);
	}

	const openPull = async () => {
		const query = new URLSearchParams({
			state: "open",
			head: `${owner}:${branch}`,
		});
		const pulls = parsed(
			z.array(pullAnswer),
			await github.rest("GET", `${base}/pulls?${query}`),
			"pull request list",
		);
		return pulls[0] === undefined ? null : pullOf(pulls[0]);
	};

	const readFile = async (ref: string) => {
		const answer = await unlessMissing(() =>
			github.rest(
				"GET",
				`${base}/contents/${path}?${new URLSearchParams({ ref })}`,
			),
		);
		if (answer === null) return null;
		const file = parsed(fileAnswer, answer, `${kind} file`);
		return {
			sha: file.sha,
			text: Buffer.from(file.content, "base64").toString("utf8"),
		};
	};

	const headSha = async () => {
		const head = await unlessMissing(
			() => github.rest("GET", `${base}/git/ref/heads/${refPath(main)}`),
			[404, 409],
		);
		if (head === null) {
			throw new BoardError(
				`${owner}/${settingsRepo} has no commit on its default branch yet, so no pull request was opened. Add a first commit, such as a README, then run ${tool} again.`,
			);
		}
		return parsed(refAnswer, head, "branch").object.sha;
	};

	const open = async (proposal: FileProposal) => {
		if (proposal.branchReady !== true) {
			const sha = await headSha();
			await unlessMissing(
				() =>
					github.rest("POST", `${base}/git/refs`, {
						ref: `refs/heads/${branch}`,
						sha,
					}),
				[422],
			);
		}

		const onBranch = await readFile(branch);
		if (onBranch?.text !== proposal.text) {
			try {
				parsed(
					putAnswer,
					await github.rest("PUT", `${base}/contents/${path}`, {
						message: proposal.title,
						content: Buffer.from(proposal.text, "utf8").toString("base64"),
						branch,
						...(onBranch === null ? {} : { sha: onBranch.sha }),
					}),
					`${kind} file write`,
				);
			} catch (error) {
				if (error instanceof GitHubError) {
					const refusal = await proposal.refusedWrite?.(error);
					if (refusal !== undefined) throw refusal;
				}
				throw error;
			}
		}

		let pull: Pull;
		try {
			pull = parsed(
				pullAnswer,
				await github.rest("POST", `${base}/pulls`, {
					title: proposal.title,
					head: branch,
					base: main,
					body: proposal.body,
				}),
				"pull request",
			);
		} catch (error) {
			if (!(error instanceof GitHubError && error.status === 422)) throw error;
			const raced = await openPull();
			if (raced === null) {
				const compared = await github
					.rest(
						"GET",
						`${base}/compare/${[main, branch].map(refPath).join("...")}`,
					)
					.then((answer) => compareAnswer.safeParse(answer))
					.catch(() => null);
				if (compared?.success === true && compared.data.ahead_by === 0) {
					throw new BoardError(
						`the branch ${branch} in ${owner}/${settingsRepo} is already part of ${main}, so GitHub opens no pull request from it. Delete that branch, then run ${tool} again.`,
					);
				}
				throw error;
			}
			return { created: false as const, pull_request: raced };
		}
		return { created: true as const, pull_request: pullOf(pull) };
	};

	return { base, main, push, openPull, readFile, headSha, open };
}

function describe(settings: Settings, owner: string, replaced: string | null) {
	const boards = settings.boards.map((board) => {
		const columns = Object.entries(board.statuses)
			.map(([state, column]) => `${state} is "${column}"`)
			.join(", ");
		return `- The board ${board.owner}#${board.project} serves ${board.repos.join(", ")}. Its states and Status columns: ${columns}.`;
	});
	const roles = Object.entries(settings.roles).map(([name, role]) => {
		const mode = settings.identities[role.identity]?.mode;
		const fallback =
			role.fallback === undefined
				? ""
				: `, and as the token identity ${role.fallback} where the App cannot act`;
		return `- ${name} works as ${role.kind}, as the ${mode === "app" ? "App" : "token"} identity ${role.identity}${fallback}.`;
	});
	const flare = Object.entries(settings.flare);
	const { byField, atField, staleAfterMinutes } = settings.claims;
	return [
		`This pull request ${replaced === null ? "adds" : "replaces"} \`${settingsPath}\`, the settings file that workbench-board reads for the boards and repositories of ${owner}.`,
		...(replaced === null
			? []
			: [
					"",
					`The file already exists on ${replaced}. This pull request replaces all of it.`,
				]),
		"",
		"What the file sets:",
		"",
		...boards,
		...roles,
		`- A claim is held in the board fields "${byField}" and "${atField}", and goes stale after ${staleAfterMinutes} minutes.`,
		flare.length === 0
			? "- No Flare project is mapped to a repository."
			: `- Flare projects map to repositories: ${flare.map(([project, repo]) => `${project} to ${repo}`).join(", ")}.`,
		"",
		"The file names where each identity's credentials come from. It holds no secret.",
		"",
		"Review the file, and merge this pull request when it is right. Then run check_setup and setup_board to add what the board is missing.",
	].join("\n");
}

export async function openSettingsPullRequest(
	github: GitHubApi,
	owner: string,
	text: string,
	settings: Settings,
) {
	const branch = `workbench-board/settings-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
	const repository = await fileBranch(
		github,
		owner,
		settingsPath,
		branch,
		"open_settings_pr",
		"settings",
	);
	const { main } = repository;
	const alreadyOpen = (pull_request: ReturnType<typeof pullOf>) => ({
		created: false,
		pull_request,
		branch,
		message:
			"a pull request for this proposal is already open, so no second one was opened",
	});

	const existing = await repository.openPull();
	if (existing !== null) return alreadyOpen(existing);

	const current = await repository.readFile(main);
	if (current?.text === text) {
		return {
			created: false,
			pull_request: null,
			branch: null,
			message: `${main} already holds this file, so no pull request is needed`,
		};
	}

	const opened = await repository.open({
		text,
		title: `${current === null ? "Add" : "Replace"} the workbench-board settings`,
		body: describe(settings, owner, current === null ? null : main),
	});
	if (!opened.created) return alreadyOpen(opened.pull_request);
	return {
		created: true,
		replaces: current !== null,
		pull_request: opened.pull_request,
		branch,
		message:
			current === null
				? `opened a pull request that adds ${settingsPath} to ${owner}/${settingsRepo}`
				: `opened a pull request that replaces ${settingsPath} in ${owner}/${settingsRepo}`,
	};
}
