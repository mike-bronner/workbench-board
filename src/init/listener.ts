import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { page } from "./manifest.js";

export interface Reply {
	status: number;
	page: string;
	after?: () => void;
}

export type Route = (query: URLSearchParams) => Reply | Promise<Reply>;

export interface Listener {
	origin: string;
	routes: Map<string, Route>;
	close(): Promise<void>;
}

export async function listen(): Promise<Listener> {
	const routes = new Map<string, Route>();
	let host = "";

	async function answer(request: IncomingMessage): Promise<Reply> {
		if (request.headers.host !== host) {
			return {
				status: 421,
				page: page("Refused", "This page answers only on its own address."),
			};
		}
		if (request.method !== "GET") {
			return {
				status: 405,
				page: page("Refused", "This page answers only GET requests."),
			};
		}
		const url = new URL(request.url ?? "/", `http://${host}`);
		const route = routes.get(url.pathname);
		if (route === undefined) {
			return { status: 404, page: page("Not found", "There is no page here.") };
		}
		return route(url.searchParams);
	}

	const server = createServer((request, response) => {
		void answer(request)
			.catch(
				(): Reply => ({
					status: 500,
					page: page("Failed", "This page could not be answered."),
				}),
			)
			.then((reply) => {
				response.writeHead(reply.status, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
					"Referrer-Policy": "no-referrer",
				});
				response.end(reply.page, () => reply.after?.());
			});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	host = `127.0.0.1:${port}`;

	return {
		origin: `http://${host}`,
		routes,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
