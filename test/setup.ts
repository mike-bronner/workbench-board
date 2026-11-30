process.env.PATH = "/nonexistent/workbench-board-tests";

globalThis.fetch = async () => {
	throw new Error("tests must not reach the network");
};
