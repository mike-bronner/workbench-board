import { z } from "zod";

export const flareOrigin = "https://flareapp.io";
export const flarePageSize = 30;

export class FlareError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "FlareError";
	}
}

const timestamp = z
	.string()
	.refine((value) => !Number.isNaN(Date.parse(value)), {
		error: "expected a time",
	});

const flareError = z.object({
	id: z.int().positive(),
	exception_class: z.string(),
	exception_message: z.string().nullable(),
	first_seen_at: timestamp,
	last_seen_at: timestamp.nullable(),
	occurrence_count: z.int().nonnegative().nullable(),
	status: z.string(),
	latest_occurrence_url_on_flare: z.string().nullable(),
});

const errorsAnswer = z.object({
	data: z.array(flareError),
	meta: z.object({ last_page: z.int().nonnegative() }).optional(),
});

export type FlareErrorEntry = z.output<typeof flareError>;

export function isFlareProject(project: string): boolean {
	return /^[1-9]\d{0,18}$/.test(project);
}

export function usableFlareToken(token: string | undefined): string {
	const value = token?.trim() ?? "";
	if (value === "") {
		throw new FlareError("the Flare token is not set");
	}
	if (!/^[\x21-\x7e]{1,4096}$/.test(value)) {
		throw new FlareError("the Flare token is not a usable token");
	}
	return value;
}

function refusal(project: string, status: number): FlareError {
	if (status === 401) {
		return new FlareError("Flare refused the token (401)", status);
	}
	if (status === 403) {
		return new FlareError(
			"Flare refused the token (403). It needs the read scope.",
			status,
		);
	}
	if (status === 404) {
		return new FlareError(
			`Flare has no project ${project} that the token can read (404)`,
			status,
		);
	}
	return new FlareError(`Flare answered ${status}`, status);
}

export async function openFlareErrorsPage(
	token: string,
	project: string,
	page: number,
): Promise<{ errors: FlareErrorEntry[]; more: boolean }> {
	if (!isFlareProject(project)) {
		throw new FlareError("a Flare project is named by its numeric id");
	}
	const url = new URL(`/api/projects/${project}/errors`, flareOrigin);
	url.searchParams.set("filter[status]", "open");
	url.searchParams.set("sort", "-first_seen_at");
	url.searchParams.set("page[number]", String(page));
	url.searchParams.set("page[size]", String(flarePageSize));
	let response: Response;
	let text: string;
	try {
		response = await fetch(url, {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "workbench-board",
			},
		});
		text = await response.text();
	} catch {
		throw new FlareError("Flare could not be reached");
	}
	if (!response.ok) throw refusal(project, response.status);
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new FlareError("Flare's errors answer is not JSON");
	}
	const parsed = errorsAnswer.safeParse(data);
	if (!parsed.success) {
		throw new FlareError("Flare's errors answer is not usable");
	}
	return {
		errors: parsed.data.data.filter((entry) => entry.status === "open"),
		more:
			parsed.data.data.length >= flarePageSize &&
			(parsed.data.meta === undefined || parsed.data.meta.last_page > page),
	};
}
