import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isFileLockHeld, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import * as AIError from "../src/error";
import { stageAgyCredentials } from "../src/providers/antigravity-cli/credentials";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-stage-test-"));
	tempDirs.push(dir);
	return dir;
}

function makeApiKey(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		token: "ya29.test-access-token",
		refreshToken: "1//test-refresh-token",
		expiresAt: Date.now() + 3_600_000,
		email: "tester@example.com",
		accountId: "sub-123",
		...overrides,
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("stageAgyCredentials", () => {
	it("stages credentials with strict permissions, leaves no temp files, and skips locking on steady-state fast path", async () => {
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-1");
		const apiKey = makeApiKey();

		await stageAgyCredentials(apiKey, geminiDir);

		const appDir = path.join(geminiDir, "antigravity-cli");
		const tokenPath = path.join(appDir, "antigravity-oauth-token");
		expect(fs.existsSync(tokenPath)).toBe(true);
		expect(fs.readdirSync(appDir)).toEqual(["antigravity-oauth-token"]);
		if (process.platform !== "win32") {
			expect(fs.lstatSync(geminiDir).mode & 0o777).toBe(0o700);
			expect(fs.lstatSync(appDir).mode & 0o777).toBe(0o700);
			expect(fs.lstatSync(tokenPath).mode & 0o777).toBe(0o600);
		}
		expect(isFileLockHeld(geminiDir)).toBe(false);

		// Hold the account lock externally: a steady-state call for the same grant must return
		// immediately via the lock-free fast path without touching the lock.
		const held = tryAcquireFileLock(geminiDir);
		expect(held).not.toBeNull();
		try {
			let sleepCalls = 0;
			await stageAgyCredentials(apiKey, geminiDir, {
				lockRetries: 1,
				lockRetryDelayMs: 10,
				sleep: async () => {
					sleepCalls += 1;
				},
			});
			expect(sleepCalls).toBe(0);
		} finally {
			held?.release();
		}
	});

	it("repairs loose geminiDir, app-data subdir, and token file permissions independently", async () => {
		if (process.platform === "win32") return;
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-perms");
		const apiKey = makeApiKey();

		await stageAgyCredentials(apiKey, geminiDir);
		const appDir = path.join(geminiDir, "antigravity-cli");
		const tokenPath = path.join(appDir, "antigravity-oauth-token");

		// 1. Loose geminiDir only
		fs.chmodSync(geminiDir, 0o755);
		await stageAgyCredentials(apiKey, geminiDir);
		expect(fs.lstatSync(geminiDir).mode & 0o777).toBe(0o700);

		// 2. Loose antigravity-cli subdir only
		fs.chmodSync(appDir, 0o755);
		await stageAgyCredentials(apiKey, geminiDir);
		expect(fs.lstatSync(appDir).mode & 0o777).toBe(0o700);

		// 3. Loose token file only
		fs.chmodSync(tokenPath, 0o644);
		await stageAgyCredentials(apiKey, geminiDir);
		expect(fs.lstatSync(tokenPath).mode & 0o777).toBe(0o600);
		expect(fs.readdirSync(appDir)).toEqual(["antigravity-oauth-token"]);
	});

	it("repairs wrong token_type rather than taking the fast path", async () => {
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-toktype");
		const apiKey = makeApiKey();

		await stageAgyCredentials(apiKey, geminiDir);
		const tokenPath = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
		const parsed = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as { token: Record<string, unknown> };
		parsed.token.token_type = "MAC";
		fs.writeFileSync(tokenPath, JSON.stringify(parsed), { mode: 0o600 });

		await stageAgyCredentials(apiKey, geminiDir);
		const repaired = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as { token: { token_type: string } };
		expect(repaired.token.token_type).toBe("Bearer");
	});

	it("rejects symlinked geminiDir (including trailing slash) and symlinked app-data subdir without mutating targets", async () => {
		if (process.platform === "win32") return;
		const root = makeTempDir();

		// Case A: symlinked geminiDir (bare and trailing slash)
		const targetDir = path.join(root, "victim-root");
		fs.mkdirSync(targetDir, { mode: 0o755 });
		fs.chmodSync(targetDir, 0o755);
		const symlinkDir = path.join(root, "acct-link");
		fs.symlinkSync(targetDir, symlinkDir);

		for (const candidate of [symlinkDir, `${symlinkDir}${path.sep}`]) {
			let caught: unknown;
			try {
				await stageAgyCredentials(makeApiKey(), candidate);
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(AIError.OAuthError);
			expect((caught as AIError.OAuthError).kind).toBe("validation");
			expect(AIError.is(AIError.classify(caught), AIError.Flag.Transient)).toBe(false);
			expect(AIError.is(AIError.classify(caught), AIError.Flag.AuthFailed)).toBe(true);
			expect((caught as Error).message).toBe("Could not stage the isolated Antigravity CLI account credentials");
			expect(fs.lstatSync(targetDir).mode & 0o777).toBe(0o755);
			expect(fs.readdirSync(targetDir)).toEqual([]);
		}

		// Case B: real geminiDir with symlinked antigravity-cli subdir
		const targetSub = path.join(root, "victim-sub");
		fs.mkdirSync(targetSub, { mode: 0o755 });
		fs.chmodSync(targetSub, 0o755);
		const realGemini = path.join(root, "acct-real");
		fs.mkdirSync(realGemini, { mode: 0o700 });
		fs.symlinkSync(targetSub, path.join(realGemini, "antigravity-cli"));

		let caughtSub: unknown;
		try {
			await stageAgyCredentials(makeApiKey(), realGemini);
		} catch (err) {
			caughtSub = err;
		}
		expect(caughtSub).toBeInstanceOf(AIError.OAuthError);
		expect((caughtSub as AIError.OAuthError).kind).toBe("validation");
		expect(AIError.is(AIError.classify(caughtSub), AIError.Flag.AuthFailed)).toBe(true);
		expect(fs.lstatSync(targetSub).mode & 0o777).toBe(0o755);
		expect(fs.readdirSync(targetSub)).toEqual([]);
	});

	it("rejects oversized token files on fast path and atomically replaces them", async () => {
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-big");
		const apiKey = makeApiKey();
		const appDir = path.join(geminiDir, "antigravity-cli");
		fs.mkdirSync(appDir, { recursive: true, mode: 0o700 });
		const tokenPath = path.join(appDir, "antigravity-oauth-token");
		fs.writeFileSync(tokenPath, "x".repeat(1024 * 1024 + 64), { mode: 0o600 });

		await stageAgyCredentials(apiKey, geminiDir);
		const staged = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as { token: { access_token: string } };
		expect(staged.token.access_token).toBe("ya29.test-access-token");
		expect(fs.readdirSync(appDir)).toEqual(["antigravity-oauth-token"]);
	});

	it("throws transient (non-AuthFailed) timeout OAuthError when lock stays contended, honors sleep(0) and AbortSignal", async () => {
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-timeout");
		fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
		const held = tryAcquireFileLock(geminiDir);
		expect(held).not.toBeNull();

		let caught: unknown;
		const delays: number[] = [];
		try {
			await stageAgyCredentials(makeApiKey(), geminiDir, {
				lockRetries: 3,
				lockRetryDelayMs: 0,
				sleep: async ms => {
					delays.push(ms);
				},
			});
		} catch (err) {
			caught = err;
		} finally {
			held?.release();
		}

		expect(delays).toEqual([0, 0]);
		expect(caught).toBeInstanceOf(AIError.OAuthError);
		const oauthErr = caught as AIError.OAuthError;
		expect(oauthErr.kind).toBe("timeout");
		expect(oauthErr.message).toBe("Could not stage the isolated Antigravity CLI account credentials");
		const flags = AIError.classify(oauthErr);
		expect(AIError.is(flags, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(flags, AIError.Flag.AuthFailed)).toBe(false);
		expect(AIError.retriable(flags)).toBe(true);

		// AbortSignal cancels a contended wait cleanly without converting to validation error.
		const held2 = tryAcquireFileLock(geminiDir);
		expect(held2).not.toBeNull();
		const ac = new AbortController();
		let abortErr: unknown;
		try {
			await stageAgyCredentials(makeApiKey(), geminiDir, {
				lockRetries: 10,
				lockRetryDelayMs: 50,
				signal: ac.signal,
				sleep: async () => {
					ac.abort(new Error("cancelled"));
				},
			});
		} catch (err) {
			abortErr = err;
		} finally {
			held2?.release();
		}
		expect(abortErr).not.toBeInstanceOf(AIError.OAuthError);
		expect(ac.signal.aborted).toBe(true);
	});

	it("succeeds under 25 concurrent callers, handles NaN retry options, and clears contention past 50 retries", async () => {
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-concurrent");
		const apiKey1 = makeApiKey({ token: "ya29.token-v1" });
		const apiKey2 = makeApiKey({ token: "ya29.token-v2" });

		// 25 concurrent cold-start callers racing on the same directory
		await Promise.all(
			Array.from({ length: 25 }, () =>
				stageAgyCredentials(apiKey1, geminiDir, { lockRetries: Number.NaN, lockRetryDelayMs: Number.NaN }),
			),
		);
		expect(isFileLockHeld(geminiDir)).toBe(false);

		// Simulate a legacy holder holding the lock for 55 retry cycles (5.5s > legacy 5.0s cap)
		// without paying real wall-clock sleep time.
		const held = tryAcquireFileLock(geminiDir);
		expect(held).not.toBeNull();
		let waitedCycles = 0;
		try {
			await stageAgyCredentials(apiKey2, geminiDir, {
				sleep: async () => {
					waitedCycles += 1;
					if (waitedCycles === 55) {
						held?.release();
					}
				},
			});
		} finally {
			held?.release();
		}

		expect(waitedCycles).toBe(55);
		const appDir = path.join(geminiDir, "antigravity-cli");
		const tokenPath = path.join(appDir, "antigravity-oauth-token");
		const staged = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as { token: { access_token: string } };
		expect(staged.token.access_token).toBe("ya29.token-v2");
		expect(fs.readdirSync(appDir)).toEqual(["antigravity-oauth-token"]);
		expect(isFileLockHeld(geminiDir)).toBe(false);
	});

	it("refuses expired credentials and empty geminiDir before touching the filesystem", async () => {
		const root = makeTempDir();
		const geminiDir = path.join(root, "acct-expired");
		const expiredKey = makeApiKey({ expiresAt: Date.now() - 10_000 });

		await expect(stageAgyCredentials(expiredKey, geminiDir)).rejects.toThrow(
			"Antigravity CLI credentials must be refreshed before use",
		);
		expect(fs.existsSync(geminiDir)).toBe(false);

		await expect(stageAgyCredentials(makeApiKey(), "   ")).rejects.toThrow(
			"Could not stage the isolated Antigravity CLI account credentials",
		);
	});
});
