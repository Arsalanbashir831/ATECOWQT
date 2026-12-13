const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { sign, verify } = require("../middleware/jwt");

test("verify accepts a token it signed", () => {
	const payload = verify(sign({ role: "supervisor", userId: "u1" }));
	assert.equal(payload.role, "supervisor");
});

test("verify returns null (never throws) for malformed input", () => {
	for (const bad of [undefined, null, "", "abc", "a.b", "a.b.c", "..", "a.b.c.d", "😀.😀.😀", {}, 42]) {
		assert.equal(verify(bad), null, `expected null for ${String(bad)}`);
	}
});

test("verify rejects a signature of the wrong length (used to throw RangeError)", () => {
	const [h, b] = sign({ role: "supervisor" }).split(".");
	assert.equal(verify(`${h}.${b}.x`), null);
});

test("verify rejects a tampered payload", () => {
	const [h, , s] = sign({ role: "inspector" }).split(".");
	const forged = Buffer.from(JSON.stringify({ role: "supervisor", exp: 9999999999 })).toString("base64url");
	assert.equal(verify(`${h}.${forged}.${s}`), null);
});

test("verify rejects expired tokens", () => {
	assert.equal(verify(sign({ role: "supervisor" }, -10)), null);
});

test("verify rejects alg=none style tokens", () => {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify({ role: "supervisor", exp: 9999999999 })).toString("base64url");
	assert.equal(verify(`${header}.${body}.`), null);
	assert.equal(verify(`${header}.${body}.${crypto.randomBytes(32).toString("base64url")}`), null);
});

test("the old hardcoded fallback secret no longer produces valid tokens", () => {
	const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify({ role: "supervisor", exp: 9999999999 })).toString("base64url");
	const sig = crypto.createHmac("sha256", "change-this-jwt-secret").update(`${header}.${body}`).digest("base64url");
	assert.equal(verify(`${header}.${body}.${sig}`), null);
});
