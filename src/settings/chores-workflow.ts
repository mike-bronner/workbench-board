import { parse } from "yaml";
import { z } from "zod";
import { maxBoardAdds } from "../action/board.js";
import { triageRole } from "../action/chore.js";
import { parsed } from "../board/items.js";
import { BoardError } from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import { githubFileReader } from "../github/file-reader.js";
import { GitHubError } from "../github/http.js";
import { loadSettingsFromGitHub, settingsPath, settingsRepo } from "./load.js";
import { fileBranch, refPath, unlessMissing } from "./pull-request.js";
import type { Settings } from "./schema.js";
import { secretKinds } from "./secrets.js";

const choresBranch = "workbench-board/chores";
const workflowPath = ".github/workflows/board-chores.yml";
const workflowFile = "board-chores.yml";
const actionRepo = "mike-bronner/workbench-board";
const tool = "open_chores_pr";
const titles = {
	add: "Add the board chores workflow",
	replace: "Replace the board chores workflow",
};

const fullSha = /^[0-9a-f]{40}$/i;
const shortSha = /^[0-9a-f]{4,39}$/i;
const releaseTag =
	/^(?:v\d+(?:\.\d+)*|\d+(?:\.\d+)+)(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const shownRef = /^[\w./-]{1,100}$/;

const refAdvice =
	"Pass a release tag of workbench-board, such as v1.2.0, or the full 40-character commit SHA, as the onboarding prompt names it.";

export function pinnedRef(ref: string | undefined): string {
	if (ref === undefined || ref.trim() === "") {
		throw new BoardError(
			`pass ref, the version of workbench-board that the workflow runs. ${refAdvice}`,
		);
	}
	if (fullSha.test(ref)) return ref.toLowerCase();
	if (ref.length <= 100 && releaseTag.test(ref)) return ref;
	const named =
		shownRef.test(ref) && secretKinds(ref).length === 0
			? `ref ${JSON.stringify(ref)}`
			: "ref";
	if (shortSha.test(ref)) {
		throw new BoardError(
			`${named} looks like a short commit SHA, which can come to match another commit. ${refAdvice}`,
		);
	}
	throw new BoardError(
		`${named} is not a release tag or a full commit SHA. A branch, such as main, moves, so the workflow would run code that nobody chose. ${refAdvice}`,
	);
}

const actionRepoAnswer = z.object({ default_branch: z.string().min(1) });
const historyAnswer = z.object({ ahead_by: z.int() });

export async function verifyRef(github: GitHubApi, ref: string) {
	if (!fullSha.test(ref)) {
		const tag = await unlessMissing(() =>
			github.rest("GET", `/repos/${actionRepo}/git/ref/tags/${refPath(ref)}`),
		);
		if (tag === null) {
			throw new BoardError(
				`ref ${JSON.stringify(ref)} is no tag of ${actionRepo}, so no pull request was opened. A branch with a version-like name is not a tag. ${refAdvice}`,
			);
		}
		return;
	}
	const main = parsed(
		actionRepoAnswer,
		await github.rest("GET", `/repos/${actionRepo}`),
		"repository",
	).default_branch;
	const compared = await unlessMissing(
		() =>
			github.rest(
				"GET",
				`/repos/${actionRepo}/compare/${refPath(main)}...${ref}`,
			),
		[404, 422],
	);
	if (
		compared === null ||
		parsed(historyAnswer, compared, "comparison").ahead_by !== 0
	) {
		throw new BoardError(
			`ref ${JSON.stringify(ref)} is no commit in the history of ${main} of ${actionRepo}, so no pull request was opened. GitHub also answers for a commit that exists only in a fork, and the workflow would run that code with the triage identity's secret. ${refAdvice}`,
		);
	}
}

const flareSecret = "FLARE_TOKEN";

const expression = (value: string) => `\${{ ${value} }}`;

const yamlWords = /^(?:y|yes|n|no|on|off|true|false|null)$/i;

const scalar = (value: string) =>
	typeof parse(value) === "string" && !yamlWords.test(value)
		? value
		: JSON.stringify(value);

interface Secret {
	name: string;
	required: boolean;
	purpose: string;
}

const sameName = (left: string, right: string) =>
	left.toLowerCase() === right.toLowerCase();

const rename = `Change that environment variable name in ${settingsPath}, merge the change, then run ${tool} again.`;

function secretsOf(settings: Settings): { role: string; secrets: Secret[] } {
	const role = triageRole(settings);
	const { identity, fallback } = settings.roles[role] ?? {};
	const primary =
		identity === undefined ? undefined : settings.identities[identity];
	if (identity === undefined || primary === undefined) {
		throw new BoardError(`the triage role ${role} names no identity`);
	}
	const secrets: Secret[] = [
		primary.mode === "app"
			? {
					name: primary.privateKey.env,
					required: true,
					purpose: `the private key of the App identity ${identity}, which the triage role ${role} acts as. Every run needs it`,
				}
			: {
					name: primary.env,
					required: true,
					purpose: `the token of the token identity ${identity}, which the triage role ${role} acts as. Every run needs it`,
				},
	];
	const backup =
		fallback === undefined ? undefined : settings.identities[fallback];
	const userBoard = settings.boards.some((board) => board.ownerType === "user");
	if (backup?.mode === "token") {
		const [first] = secrets as [Secret];
		if (sameName(backup.env, first.name)) {
			throw new BoardError(
				`the triage role ${role} reads the secret of ${identity} and of its fallback ${fallback} from ${first.name}, and GitHub treats secret names in any letter case as one secret, so one secret would have to hold both an App key and a token. Give the fallback its own environment variable name in ${settingsPath}, merge the change, then run ${tool} again.`,
			);
		}
		secrets.push(
			userBoard
				? {
						name: backup.env,
						required: true,
						purpose: `the token of the token identity ${fallback}. ${role} acts as it on every user-owned board, and the settings hold one, so every run needs it`,
					}
				: {
						name: backup.env,
						required: false,
						purpose: `the token of the token identity ${fallback}. ${role} acts as it only on a board whose owner has no installation of the App ${identity}. Set it only when a board is such a case`,
					},
		);
	}
	for (const { name } of secrets) {
		if (/^github_/i.test(name)) {
			throw new BoardError(
				`the settings read a secret of the triage role ${role} from ${name}, and GitHub allows no Actions secret whose name starts with GITHUB_. ${rename}`,
			);
		}
		if (Object.keys(settings.flare).length > 0 && sameName(name, flareSecret)) {
			throw new BoardError(
				`the settings read a secret of the triage role ${role} from ${name}, and the workflow passes the secret ${flareSecret} to Flare, because the settings map a Flare project. GitHub treats secret names in any letter case as one secret, so a GitHub credential would go to Flare. ${rename}`,
			);
		}
	}
	return { role, secrets };
}

export function choresWorkflow(owner: string, ref: string, settings: Settings) {
	const { role, secrets: identitySecrets } = secretsOf(settings);
	const flare = Object.keys(settings.flare).length > 0;
	const secrets = [
		...identitySecrets,
		...(flare
			? [
					{
						name: flareSecret,
						required: true,
						purpose:
							"a Flare personal access token with the read scope. Every run needs it, because the settings map a Flare project",
					},
				]
			: []),
	];
	const text = [
		"name: Board chores",
		"",
		"on:",
		"  schedule:",
		'    - cron: "7,22,37,52 * * * *"',
		"  workflow_dispatch:",
		"",
		"permissions:",
		"  contents: read",
		"",
		"jobs:",
		"  chores:",
		"    runs-on: ubuntu-latest",
		"    steps:",
		`      - uses: ${actionRepo}@${pinnedRef(ref)}`,
		"        with:",
		`          owner: ${scalar(owner)}`,
		...(flare
			? [`          flare-token: ${expression(`secrets.${flareSecret}`)}`]
			: []),
		"        env:",
		`          GITHUB_TOKEN: ${expression("github.token")}`,
		...identitySecrets.map(
			({ name }) => `          ${name}: ${expression(`secrets.${name}`)}`,
		),
		"",
	].join("\n");
	return { text, role, secrets };
}

const listed = (names: string[]) =>
	names.length <= 1
		? (names[0] ?? "")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function secretCheck(owner: string, secrets: Secret[]) {
	const required = secrets.filter((secret) => secret.required);
	const optional = secrets.filter((secret) => !secret.required);
	return [
		`Check that gh secret list --repo ${owner}/${settingsRepo} lists ${listed(required.map(({ name }) => name))}.`,
		...optional.map(
			({ name }) =>
				`${name} is needed only on a board whose owner has no installation of the triage role's App, so ask the person to set it only then.`,
		),
	].join(" ");
}

function versionLine(ref: string) {
	return fullSha.test(ref)
		? `- It runs workbench-board at the commit \`${ref}\`. A newer version runs only after someone changes that line.`
		: `- It runs workbench-board at the tag \`${ref}\`. When that tag moves to a newer version, as a major tag such as \`v1\` does, the next run uses that version without a change here. Otherwise a newer version runs only after someone changes that line.`;
}

function boardLines(settings: Settings) {
	return settings.boards.map((board) => {
		const first = Object.values(board.statuses)[0];
		return `- It adds the open issues of ${board.repos.join(", ")} to the board ${board.owner}#${board.project} when they are not on it yet, in the column "${first}".`;
	});
}

function warningOf(settings: Settings) {
	const repos = settings.boards.flatMap((board) => board.repos);
	return `Each run adds the open issues of ${repos.join(", ")} that are not on their board yet to that board, in its first state, up to ${maxBoardAdds} issues a run. The first runs can add many older open issues.`;
}

function describe(
	owner: string,
	ref: string,
	settings: Settings,
	built: ReturnType<typeof choresWorkflow>,
	replaced: string | null,
) {
	const required = built.secrets.filter((secret) => secret.required);
	const one = required.length === 1;
	return [
		`This pull request ${replaced === null ? "adds" : "replaces"} \`${workflowPath}\`, a GitHub Actions workflow that runs the workbench-board chores for the boards of ${owner}.`,
		...(replaced === null
			? []
			: [
					"",
					`A different file already exists on ${replaced}. This pull request replaces all of it.`,
				]),
		"",
		"What the workflow does:",
		"",
		"- It runs four times an hour, at 7, 22, 37 and 52 minutes past the hour, when GitHub's scheduler is less busy. GitHub can start a scheduled run late, or skip it. Anyone with write access can also start a run by hand.",
		versionLine(ref),
		`- It acts as ${built.role}, the triage role of the settings file \`${settingsPath}\`.`,
		...boardLines(settings),
		`- Each run adds at most ${maxBoardAdds} issues to the boards. So the first runs can add many older open issues, until every open issue is on its board.`,
		...(Object.keys(settings.flare).length > 0
			? [
					`- It opens an issue for each new error of the Flare projects that the settings map: ${Object.entries(
						settings.flare,
					)
						.map(([project, repo]) => `${project} to ${repo}`)
						.join(", ")}.`,
				]
			: []),
		`- It clears board claims older than ${settings.claims.staleAfterMinutes} minutes.`,
		"",
		"Before you merge:",
		"",
		...built.secrets.map(
			({ name, purpose }) =>
				`- The Actions secret \`${name}\` holds ${purpose}.`,
		),
		"",
		`Check that \`gh secret list --repo ${owner}/${settingsRepo}\` lists ${listed(required.map(({ name }) => `\`${name}\``))}. Without ${one ? "it" : "them"}, every run fails. This pull request holds no secret.`,
		"",
		`After you merge, start the first run by hand: \`gh workflow run ${workflowFile} --repo ${owner}/${settingsRepo}\`, or Run workflow on the Actions tab.`,
	].join("\n");
}

const withheld = "(a line withheld because it looks like it holds a secret)";
const maxShownLines = 20;

const pinnedAction = /^(\s*-?\s*uses:\s*[\w.-]+\/[\w./-]+)@[0-9a-f]{40}(\s*)$/i;

const shownLine = (line: string) =>
	secretKinds(line.replace(pinnedAction, "$1$2")).length > 0 ? withheld : line;

function onlyIn(lines: string[], other: string[], show = shownLine) {
	const seen = new Set(other);
	const kept = lines.filter((line) => line.trim() !== "" && !seen.has(line));
	return {
		lines: kept.slice(0, maxShownLines).map(show),
		more: Math.max(0, kept.length - maxShownLines),
	};
}

function linesOf(text: string) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function otherDifferences(current: string, wanted: string) {
	const blank = (lines: string[]) =>
		JSON.stringify(lines.filter((line) => line.trim() === ""));
	const filled = (lines: string[]) =>
		JSON.stringify(lines.filter((line) => line.trim() !== ""));
	const [left, right] = [linesOf(current), linesOf(wanted)];
	const found = [
		...(current.includes("\r") !== wanted.includes("\r")
			? ["line endings"]
			: []),
		...(current.replace(/\r\n/g, "\n").endsWith("\n") !==
		wanted.replace(/\r\n/g, "\n").endsWith("\n")
			? ["the final newline"]
			: []),
		...(blank(left) !== blank(right) ? ["blank lines"] : []),
		...(filled(left) !== filled(right)
			? ["the order or repetition of lines"]
			: []),
	];
	return `The files hold the same lines, and differ in ${found.length === 0 ? "characters that no line shows" : listed(found)}.`;
}

export function differences(current: string, wanted: string) {
	const left = current.split(/\r?\n/);
	const right = wanted.split(/\r?\n/);
	const only_in_existing = onlyIn(left, right);
	const only_in_generated = onlyIn(right, left, (line) => line);
	return {
		only_in_existing,
		only_in_generated,
		...(only_in_existing.lines.length === 0 &&
		only_in_generated.lines.length === 0
			? { other: otherDifferences(current, wanted) }
			: {}),
	};
}

const refAnswer = z.object({ object: z.object({ sha: z.string().min(1) }) });
const compareAnswer = z.object({
	ahead_by: z.int(),
	behind_by: z.int(),
	commits: z.array(z.object({ commit: z.object({ message: z.string() }) })),
	files: z.array(z.object({ filename: z.string() })).optional(),
});

const plural = (count: number, one: string) =>
	`${count} ${one}${count === 1 ? "" : "s"}`;

type BranchState = "created" | "moved" | "reused";

const movedNote = `Before the write, the branch ${choresBranch} held no commit of its own and lacked commits of the default branch, so it was moved forward to the default branch, without force and without losing a commit.`;

class WriteRefusal extends BoardError {}

async function prepareBranch(
	github: GitHubApi,
	owner: string,
	base: string,
	main: string,
	head: string,
): Promise<BranchState> {
	const refUrl = `${base}/git/refs/heads/${refPath(choresBranch)}`;
	const existing = await unlessMissing(() =>
		github.rest("GET", `${base}/git/ref/heads/${refPath(choresBranch)}`),
	);
	if (existing === null) {
		await github.rest("POST", `${base}/git/refs`, {
			ref: `refs/heads/${choresBranch}`,
			sha: head,
		});
		return "created";
	}
	parsed(refAnswer, existing, "branch");
	const compared = parsed(
		compareAnswer,
		await github.rest(
			"GET",
			`${base}/compare/${[main, choresBranch].map(refPath).join("...")}`,
		),
		"comparison",
	);
	const { ahead_by: ahead, behind_by: behind, commits, files = [] } = compared;
	if (ahead === 0) {
		if (behind > 0) {
			await github.rest("PATCH", refUrl, { sha: head, force: false });
			return "moved";
		}
		return "reused";
	}
	const ownWrite =
		behind === 0 &&
		commits.length === ahead &&
		commits.every(({ commit }) =>
			Object.values(titles).includes(commit.message.trim()),
		) &&
		files.length > 0 &&
		files.every(({ filename }) => filename === workflowPath);
	if (ownWrite) return "reused";
	throw new BoardError(
		[
			`The branch ${choresBranch} in ${owner}/${settingsRepo} holds ${plural(ahead, "commit")} that ${main} lacks${behind > 0 ? `, and lacks ${plural(behind, "commit")} of ${main}` : ""}, such as from an earlier pull request that was merged or closed.`,
			`A pull request from it would carry those changes or conflict with ${main}, so none was opened.`,
			"This tool never deletes a branch it did not create, because the branch can hold a person's work.",
			`Show the person the branch. When nothing on it is needed, they delete it, or ask you to, with gh api -X DELETE repos/${owner}/${settingsRepo}/git/refs/heads/${choresBranch}. Then run ${tool} again.`,
		].join(" "),
	);
}

function scopeRefusal(
	github: GitHubApi,
	owner: string,
	base: string,
	branch: () => BranchState,
) {
	return async (error: GitHubError) => {
		if (error.status !== 403 && error.status !== 404) return undefined;
		let left =
			branch() === "moved"
				? `${movedNote} It stays without the file, and the next run reuses it.`
				: `The branch ${choresBranch} was there before this run and was left as it was. The next run reuses it.`;
		if (branch() === "created") {
			const removed = await github
				.rest("DELETE", `${base}/git/refs/heads/${refPath(choresBranch)}`)
				.then(
					() => true,
					() => false,
				);
			left = removed
				? `The branch ${choresBranch} that this run created was deleted again.`
				: `The branch ${choresBranch} that this run created could not be deleted. It stays without the file, and the next run reuses it.`;
		}
		return new WriteRefusal(
			[
				`GitHub refused to write ${workflowPath} in ${owner}/${settingsRepo} with ${error.status}, so no pull request was opened.`,
				"GitHub answers this way when the token of the gh login lacks the workflow scope, which every change to a workflow file needs.",
				"Run gh auth refresh -s workflow, check that gh auth status lists the workflow scope, and run open_chores_pr again.",
				`When the scope is there, check that ${github.identity} can push to ${owner}/${settingsRepo}.`,
				left,
			].join(" "),
		);
	};
}

export async function openChoresPullRequest(
	github: GitHubApi,
	owner: string,
	ref: string | undefined,
	replace: boolean,
) {
	const pinned = pinnedRef(ref);
	await verifyRef(github, pinned);
	const repository = await fileBranch(
		github,
		owner,
		workflowPath,
		choresBranch,
		tool,
		"chores",
	);
	const { base, main } = repository;
	const head = await repository.headSha();
	const settings = await loadSettingsFromGitHub(
		owner,
		githubFileReader(github),
	);
	if (settings === null) {
		throw new BoardError(
			`${main} of ${owner}/${settingsRepo} holds no settings file ${settingsPath}, so no pull request was opened. The workflow is built from the merged settings. Open the settings pull request with open_settings_pr, wait until the person merges it, then run ${tool} again.`,
		);
	}
	const built = choresWorkflow(owner, pinned, settings);
	const check = secretCheck(owner, built.secrets);
	const facts = {
		secrets: built.secrets,
		warning: warningOf(settings),
		file: built.text,
	};
	const run = `gh workflow run ${workflowFile} --repo ${owner}/${settingsRepo}`;
	const next = `${check} Give the person the pull request's url, and wait until they merge it. Then start the first run with ${run}.`;

	const alreadyOpen = async (
		pull_request: NonNullable<Awaited<ReturnType<typeof repository.openPull>>>,
	) => {
		const onBranch = await repository.readFile(choresBranch);
		const matches = onBranch?.text === built.text;
		return {
			created: false,
			pull_request,
			branch: choresBranch,
			file_matches: matches,
			...(matches || onBranch === null
				? {}
				: { differences: differences(onBranch.text, built.text) }),
			...facts,
			message: matches
				? `a pull request from ${choresBranch} is already open, so no second one was opened`
				: `a pull request from ${choresBranch} is already open, so no second one was opened. Its ${workflowPath} ${onBranch === null ? "is missing" : "differs from the generated file"}, so show the person ${onBranch === null ? "the pull request" : "the differences"} before they merge it`,
			next,
		};
	};

	const existing = await repository.openPull();
	if (existing !== null) return alreadyOpen(existing);

	const current = await repository.readFile(main);
	if (current?.text === built.text) {
		return {
			created: false,
			pull_request: null,
			branch: null,
			...facts,
			message: `${main} already holds this workflow file, so there is nothing to do`,
			next: `${check} Then start a run with ${run}.`,
		};
	}
	if (current !== null && !replace) {
		return {
			created: false,
			pull_request: null,
			branch: null,
			differences: differences(current.text, built.text),
			...facts,
			message: `${main} already holds a different ${workflowPath}, so it was left alone and no pull request was opened`,
			next: `Show the person the differences. Replacing the file is their decision. When they want it replaced, run ${tool} again with replace: true. When they keep their file, check that it reads the secrets above. ${check} Then start a run with ${run}.`,
		};
	}

	const branch = await prepareBranch(github, owner, base, main, head);
	const moved = branch === "moved";
	const withMove = <T extends { message: string }>(answer: T) =>
		moved
			? {
					...answer,
					branch_moved: true,
					message: `${answer.message}. ${movedNote}`,
				}
			: answer;
	let opened: Awaited<ReturnType<typeof repository.open>>;
	try {
		opened = await repository.open({
			text: built.text,
			title: current === null ? titles.add : titles.replace,
			body: describe(
				owner,
				pinned,
				settings,
				built,
				current === null ? null : main,
			),
			branchReady: true,
			refusedWrite: scopeRefusal(github, owner, base, () => branch),
		});
	} catch (error) {
		if (
			branch !== "reused" &&
			!(error instanceof WriteRefusal) &&
			(error instanceof GitHubError || error instanceof BoardError)
		) {
			throw new BoardError(
				`${error.message} ${moved ? `${movedNote} The next run reuses it.` : `The branch ${choresBranch} that this run created stays, and the next run reuses it.`}`,
			);
		}
		throw error;
	}
	if (!opened.created) return withMove(await alreadyOpen(opened.pull_request));
	return withMove({
		created: true,
		replaces: current !== null,
		pull_request: opened.pull_request,
		branch: choresBranch,
		...facts,
		message:
			current === null
				? `opened a pull request that adds ${workflowPath} to ${owner}/${settingsRepo}`
				: `opened a pull request that replaces ${workflowPath} in ${owner}/${settingsRepo}`,
		next,
	});
}
