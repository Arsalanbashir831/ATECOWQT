// Route-level authorization matrix. Handlers are never allowed to reach MongoDB:
// bufferCommands is off, so any request that passes the auth gate fails fast with a 500.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const cookieParser = require("cookie-parser");
const mongoose = require("mongoose");

mongoose.set("bufferCommands", false);
// No database in this test: don't let model index builds wait for a connection and keep the process alive.
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const { authContext } = require("../middleware/auth");
const { sign } = require("../middleware/jwt");

const stubUpload = Object.assign((req, res, next) => next(), { single: () => (req, res, next) => next() });

const app = express();
app.set("view engine", "ejs");
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use((req, res, next) => { req.session = {}; next(); });
app.use(authContext);
app.use("/", require("../routes/index"));
app.use("/report", require("../routes/report"));
app.use("/certificate", require("../routes/certificate")(stubUpload));
app.use("/card", require("../routes/card")(stubUpload));
app.use("/operator", require("../routes/operator")(stubUpload));
app.use("/aasia-steel-card", require("../routes/aasia-steel-card")(stubUpload));
app.use("/api", require("../routes/api"));
app.use((req, res) => res.status(404).json({ error: "not found" }));
app.use((err, req, res, next) => res.status(500).json({ error: "handler reached" })); // handler ran = gate passed

let server, base;
test.before(() => new Promise((resolve) => {
	server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
}));
test.after(() => new Promise((resolve) => {
	server.close(resolve);
	server.closeAllConnections(); // drop keep-alive sockets so the process can exit
}));

const cookie = (role) => `ateco-token=${sign({ role, userId: role, name: role, email: `${role}@x.test` })}`;
const call = (method, path, who) => fetch(base + path, {
	method,
	redirect: "manual",
	signal: AbortSignal.timeout(5000), // a hung handler fails the test instead of stalling the run
	headers: { Accept: "application/json", ...(who ? { Cookie: cookie(who) } : {}), "Content-Type": "application/json" },
	body: method === "GET" ? undefined : "{}",
});

// Everything that mutates or lists data. [method, path, roles allowed]
const SUPERVISOR_ONLY = [
	["GET", "/certificate/"], ["POST", "/certificate/insert"], ["POST", "/certificate/edit/certificate_1"],
	["POST", "/certificate/update/certificate_1"], ["POST", "/certificate/duplicate/certificate_1"],
	["POST", "/certificate/delete/certificate_1"], ["POST", "/certificate/restore/certificate_1"],
	["GET", "/operator/"], ["GET", "/operator/list"], ["POST", "/operator/insert"], ["POST", "/operator/edit/operator_1"],
	["POST", "/operator/update/operator_1"], ["POST", "/operator/duplicate/operator_1"], ["POST", "/operator/delete/operator_1"],
	["GET", "/card/"], ["POST", "/card/insert"], ["GET", "/card/edit/c-1"], ["POST", "/card/update/c-1"],
	["POST", "/card/duplicate/c-1"], ["POST", "/card/delete/c-1"],
	["GET", "/aasia-steel-card/"], ["POST", "/aasia-steel-card/insert"], ["GET", "/aasia-steel-card/edit/asc-1"],
	["POST", "/aasia-steel-card/update/asc-1"], ["POST", "/aasia-steel-card/duplicate/asc-1"], ["POST", "/aasia-steel-card/delete/asc-1"],
	["POST", "/operator/restore/operator_1"], ["POST", "/card/restore/c-1"], ["POST", "/aasia-steel-card/restore/asc-1"],
	["POST", "/report/restore/1/row/abc"],
	["POST", "/api/update-all-qr"],
	["GET", "/supervisor"],
];
const SHARED_WITH_INSPECTOR = [
	["GET", "/report/"], ["POST", "/report/insert"], ["POST", "/report/edit/1"], ["POST", "/report/update/1"],
	["POST", "/report/view/1"], ["POST", "/report/delete/1/row/abc"],
];

for (const [method, path] of SUPERVISOR_ONLY) {
	test(`${method} ${path} is supervisor-only`, async () => {
		const anon = await call(method, path);
		assert.ok([401, 302].includes(anon.status), `anonymous got ${anon.status}`);
		const inspector = await call(method, path, "inspector");
		assert.equal(inspector.status, 403, `inspector got ${inspector.status}`);
		const supervisor = await call(method, path, "supervisor");
		assert.ok(![401, 403].includes(supervisor.status), `supervisor was blocked with ${supervisor.status}`);
	});
}

for (const [method, path] of SHARED_WITH_INSPECTOR) {
	test(`${method} ${path} needs a supervisor or inspector`, async () => {
		const anon = await call(method, path);
		assert.ok([401, 302].includes(anon.status), `anonymous got ${anon.status}`);
		for (const role of ["supervisor", "inspector"]) {
			const res = await call(method, path, role);
			assert.ok(![401, 403].includes(res.status), `${role} was blocked with ${res.status}`);
		}
	});
}

test("mutations that used to be GET no longer respond to GET", async () => {
	for (const path of ["/certificate/delete/certificate_1", "/operator/delete/operator_1", "/card/delete/c-1",
		"/aasia-steel-card/delete/asc-1", "/certificate/restore/certificate_1", "/report/delete/1/row/abc"]) {
		const res = await call("GET", path, "supervisor");
		assert.equal(res.status, 404, `GET ${path} should not exist (got ${res.status})`);
	}
});

test("QR view pages stay public (anonymous requests reach the handler)", async () => {
	for (const path of ["/certificate/view/certificate_1", "/operator/view/operator_1", "/operator/view-aws/operator_1",
		"/card/view/c-1", "/aasia-steel-card/view/asc-1"]) {
		const res = await call("GET", path);
		assert.ok(![401, 403, 302].includes(res.status), `${path} must stay public (got ${res.status})`);
	}
});

test("a view-looking path cannot be used to smuggle a write", async () => {
	const res = await call("POST", "/certificate/view/certificate_1");
	assert.ok([401, 302].includes(res.status), `got ${res.status}`);
});

test("public registration endpoint is gone", async () => {
	const res = await call("POST", "/auth/register");
	assert.equal(res.status, 404);
});

test("test/debug upload endpoints are gone", async () => {
	for (const [m, p] of [["GET", "/certificate/test"], ["GET", "/certificate/upload-test"], ["POST", "/certificate/test-upload"],
		["GET", "/operator/test"], ["GET", "/operator/upload-test"], ["POST", "/operator/test-upload"]]) {
		const res = await call(m, p, "supervisor");
		assert.equal(res.status, 404, `${m} ${p} still exists (${res.status})`);
	}
});

test("a malformed cookie is treated as anonymous instead of crashing every request", async () => {
	const res = await fetch(base + "/certificate/delete/x", { method: "POST", redirect: "manual",
		headers: { Cookie: "ateco-token=a.b.c", Accept: "application/json" } });
	assert.equal(res.status, 401);
});
