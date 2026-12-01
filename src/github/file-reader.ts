import { z } from "zod";
import type { GitHubFileReader } from "../settings/load.js";
import type { GitHubApi } from "./client.js";
import { GitHubError } from "./http.js";

const wholeFile = z.object({
	type: z.literal("file"),
	encoding: z.literal("base64"),
	content: z.string(),
});

export function githubFileReader(github: GitHubApi): GitHubFileReader {
	return {
		async readFile(owner, repo, path, ref) {
			const parts = [owner, repo, ...path.split("/")];
			if (parts.some((part) => ["", ".", ".."].includes(part))) {
				throw new GitHubError(
					"a file path must name a file inside a repository",
				);
			}
			const [ownerPart, repoPart, ...pathParts] = parts.map(encodeURIComponent);
			const query = ref === undefined ? "" : `?${new URLSearchParams({ ref })}`;
			let answer: unknown;
			try {
				answer = await github.rest(
					"GET",
					`/repos/${ownerPart}/${repoPart}/contents/${pathParts.join("/")}${query}`,
				);
			} catch (error) {
				if (error instanceof GitHubError && error.status === 404) return null;
				throw error;
			}
			const parsed = wholeFile.safeParse(answer);
			if (!parsed.success) {
				throw new GitHubError(
					`${owner}/${repo}/${path}${ref === undefined ? "" : ` at ref ${ref}`} is not a file GitHub returns whole`,
				);
			}
			return Buffer.from(parsed.data.content, "base64").toString("utf8");
		},
	};
}
