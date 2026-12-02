/**
 * agy 1.5.9's native consumer credential format (cli/backend/auth token storage).
 * Only host-owned --gemini-dir directories are read/written here. The encrypted
 * omp credential store remains the durable owner of exported OAuth grants.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { REMOTE_REFRESH_SENTINEL } from "../../auth/types";
import * as AIError from "../../error";
import type { OAuthCredentials } from "../../registry/oauth/types";
import type { FetchImpl } from "../../types";

const PROVIDER = "antigravity-cli";
// ACP stores credentials under app-data-dir, whose default is the
// antigravity-cli subdirectory of --gemini-dir (not directly in gemini-dir).
const TOKEN_FILE = path.join("antigravity-cli", "antigravity-oauth-token");
const MAX_TOKEN_FILE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const EXPIRY_SKEW_MS = 60_000;
const STAGE_LOCK_RETRIES = 600;
const STAGE_LOCK_RETRY_DELAY_MS = 100;
// These public installed-application credentials match agy's getOauthParams
// consumer branch, not Gemini CLI's different OAuth client.
export const AGY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const CLIENT_SECRET = Buffer.from("R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY=", "base64").toString();

function invalid(message: string): AIError.OAuthError {
	return new AIError.OAuthError(message, { kind: "validation", provider: PROVIDER });
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function json(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		throw invalid("Antigravity CLI credential data is not valid JSON; sign in again");
	}
}

/** ID-token claims are identity metadata only; never used to authenticate requests. */
function identity(idToken: unknown): Pick<OAuthCredentials, "email" | "accountId"> {
	if (typeof idToken !== "string") return {};
	try {
		const part = idToken.split(".")[1];
		if (!part) return {};
		const claims = record(JSON.parse(Buffer.from(part, "base64url").toString()));
		return {
			email: nonempty(claims?.email) ? claims.email : undefined,
			accountId: nonempty(claims?.sub) ? claims.sub : undefined,
		};
	} catch {
		return {};
	}
}

/** Parse the native consumer grant, not Gemini CLI's oauth_creds.json. */
export function parseAgyStoredCredentials(value: unknown): OAuthCredentials {
	const stored = record(value);
	const token = record(stored?.token);
	if (stored?.auth_method !== "consumer") {
		throw invalid("Antigravity CLI requires a consumer OAuth login; sign in with Google again");
	}
	const expires = typeof token?.expiry === "string" ? Date.parse(token.expiry) : Number.NaN;
	if (!nonempty(token?.access_token) || !Number.isFinite(expires) || expires <= 0) {
		throw invalid("Antigravity CLI did not export a valid access token and expiry; sign in again");
	}
	if (!nonempty(token?.refresh_token) || token.refresh_token === REMOTE_REFRESH_SENTINEL) {
		throw invalid("Antigravity CLI did not export a refreshable grant; sign in again");
	}
	const claims = identity(stored.id_token);
	return {
		access: token.access_token,
		refresh: token.refresh_token,
		expires,
		email: claims.email ?? (nonempty(stored.id_token_email) ? stored.id_token_email : undefined),
		accountId: claims.accountId,
	};
}

/** Read only the isolated directory supplied to the successful login process. */
export async function exportAgyCredentials(geminiDir: string): Promise<OAuthCredentials> {
	let contents: string;
	try {
		const file = path.join(geminiDir, TOKEN_FILE);
		if ((await fs.stat(file)).size > MAX_TOKEN_FILE_BYTES) throw new Error();
		contents = await fs.readFile(file, "utf8");
	} catch {
		throw invalid("Antigravity CLI did not write its isolated credential file; sign in again");
	}
	return parseAgyStoredCredentials(json(contents));
}

/** Decode the existing registry's api-key-format "structured" envelope. */
export function parseAgyApiKey(apiKey: string): OAuthCredentials {
	const value = record(json(apiKey));
	if (
		!nonempty(value?.token) ||
		!nonempty(value?.refreshToken) ||
		typeof value?.expiresAt !== "number" ||
		!Number.isFinite(value.expiresAt) ||
		value.expiresAt <= 0 ||
		value.expiresAt > 8.64e15
	) {
		throw invalid("Antigravity CLI requires exported OAuth credentials; use /login antigravity-cli");
	}
	return {
		access: value.token,
		refresh: value.refreshToken,
		expires: value.expiresAt,
		email: nonempty(value.email) ? value.email : undefined,
		accountId: nonempty(value.accountId) ? value.accountId : undefined,
	};
}

/** Stable account namespace: token rotation never changes conversation ownership. */
export function agyCredentialKey(apiKey: string): string {
	const credentials = parseAgyApiKey(apiKey);
	// Native ACP login retains id_token_email, often without a subject. Prefer
	// that identity so a later refresh adding an ID token cannot move accounts.
	const account = credentials.email
		? `email:${credentials.email.trim().toLowerCase()}`
		: credentials.accountId
			? `sub:${credentials.accountId}`
			: undefined;
	if (!account) throw invalid("Antigravity CLI credentials have no account identity; sign in again");
	return createHash("sha256").update(account).digest("hex");
}

/** Revision of the credential source cached by agy; native grants refresh in-process. */
export function agyCredentialVersion(apiKey: string): string {
	const credentials = parseAgyApiKey(apiKey);
	const source =
		credentials.refresh === REMOTE_REFRESH_SENTINEL
			? [credentials.refresh, credentials.access, credentials.expires]
			: [credentials.refresh];
	return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

/**
 * Apply ONLY to agy's subprocess, never omp or host-executed tools.
 * agy has no file-storage flag. Its native sshDetector checks SSH_TTY for a
 * nonempty value (it does not open the path), selecting file-only storage for
 * the process lifetime. This explicit headless marker prevents both reads and
 * writes of the user's global keychain, including during login and refresh.
 */
export function agyCredentialEnv(): Record<string, string> {
	return { SSH_TTY: "omp-agy-file-auth" };
}

export interface StageAgyCredentialsOptions {
	lockRetries?: number;
	lockRetryDelayMs?: number;
	signal?: AbortSignal;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface StagedTokenPayload {
	access_token: string;
	token_type: "Bearer";
	refresh_token: string | undefined;
	expiry: string;
}

function assertNotSymlinkOrNonDirSync(dirPath: string, allowMissing: boolean): void {
	try {
		const st = fsSync.lstatSync(dirPath);
		if (!st.isDirectory()) throw new Error("not a real directory");
	} catch (error) {
		if (allowMissing && (error as NodeJS.ErrnoException)?.code === "ENOENT") return;
		throw error;
	}
}

function isStagedMatchSync(
	geminiDir: string,
	file: string,
	token: StagedTokenPayload,
	email: string | undefined,
): boolean {
	try {
		const dirStat = fsSync.lstatSync(geminiDir);
		const parentStat = fsSync.lstatSync(path.dirname(file));
		const fileStat = fsSync.lstatSync(file);
		if (!dirStat.isDirectory() || !parentStat.isDirectory() || !fileStat.isFile()) {
			return false;
		}
		if (fileStat.size > MAX_TOKEN_FILE_BYTES) {
			return false;
		}
		if (process.platform !== "win32") {
			if ((dirStat.mode & 0o777) !== 0o700) return false;
			if ((parentStat.mode & 0o777) !== 0o700) return false;
			if ((fileStat.mode & 0o777) !== 0o600) return false;
		}
		const staged = record(json(fsSync.readFileSync(file, "utf8")));
		const stagedToken = record(staged?.token);
		return (
			staged?.auth_method === "consumer" &&
			stagedToken?.access_token === token.access_token &&
			stagedToken.token_type === token.token_type &&
			stagedToken.refresh_token === token.refresh_token &&
			stagedToken.expiry === token.expiry &&
			staged.id_token_email === email
		);
	} catch {
		return false;
	}
}

function stagingTimeoutError(): AIError.OAuthError {
	return new AIError.OAuthError("Could not stage the isolated Antigravity CLI account credentials", {
		kind: "timeout",
		provider: PROVIDER,
	});
}

/**
 * Atomically import a resolved grant into the account's private --gemini-dir.
 * Steady-state turns take a lock-free fast path when the on-disk file and modes
 * already match. Replacement and readback hold one lock inside a single
 * synchronous stack frame (zero awaits or microtask hops while locked) so a
 * concurrent event-loop stall cannot starve other OMP processes.
 * The caller must use agyCredentialEnv and agyCredentialKey-isolated directories.
 * Broker refresh sentinels are NEVER sent to Google: the host must reload its
 * persisted conversation when agyCredentialVersion changes after broker refresh.
 */
export async function stageAgyCredentials(
	apiKey: string,
	geminiDir: string,
	options: StageAgyCredentialsOptions = {},
): Promise<void> {
	options.signal?.throwIfAborted();
	const credentials = parseAgyApiKey(apiKey);
	agyCredentialKey(apiKey);
	if (credentials.expires <= Date.now()) throw invalid("Antigravity CLI credentials must be refreshed before use");
	if (!nonempty(geminiDir)) throw invalid("Could not stage the isolated Antigravity CLI account credentials");
	// Normalize with path.resolve so trailing slashes (e.g. "/path/link/") cannot
	// cause POSIX lstat(2) to follow a symlinked geminiDir.
	const dir = path.resolve(geminiDir);
	const token: StagedTokenPayload = {
		access_token: credentials.access,
		token_type: "Bearer",
		refresh_token: credentials.refresh === REMOTE_REFRESH_SENTINEL ? undefined : credentials.refresh,
		expiry: new Date(credentials.expires).toISOString(),
	};
	const file = path.join(dir, TOKEN_FILE);
	// Lock-free fast path: atomic write+rename guarantees readers see a complete file.
	if (isStagedMatchSync(dir, file, token, credentials.email)) {
		return;
	}
	const temporary = `${file}.${randomUUID()}.tmp`;
	const retries =
		typeof options.lockRetries === "number" && Number.isFinite(options.lockRetries)
			? Math.max(1, Math.trunc(options.lockRetries))
			: STAGE_LOCK_RETRIES;
	const retryDelayMs =
		typeof options.lockRetryDelayMs === "number" && Number.isFinite(options.lockRetryDelayMs)
			? Math.max(0, options.lockRetryDelayMs)
			: STAGE_LOCK_RETRY_DELAY_MS;
	const sleep = options.sleep ?? ((ms, signal) => scheduler.wait(ms, signal ? { signal } : undefined));
	try {
		assertNotSymlinkOrNonDirSync(dir, true);
		assertNotSymlinkOrNonDirSync(path.dirname(file), true);
		// Non-Linux locks create `${dir}.lock` beside this directory.
		await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		let lock: FileLockHandle | null = null;
		for (let attempt = 0; attempt < retries; attempt++) {
			options.signal?.throwIfAborted();
			lock = tryAcquireFileLock(dir);
			if (lock) break;
			if (attempt + 1 < retries) {
				await sleep(retryDelayMs, options.signal);
			}
		}
		if (!lock) {
			throw stagingTimeoutError();
		}
		// Hold the cross-process lock inside one unbroken synchronous stack frame
		// (zero awaits, zero microtask hops) so synchronous work in this process
		// cannot stall lock.release() and starve concurrent OMP sessions.
		let wroteTemporary = false;
		try {
			if (isStagedMatchSync(dir, file, token, credentials.email)) {
				return;
			}
			assertNotSymlinkOrNonDirSync(dir, false);
			assertNotSymlinkOrNonDirSync(path.dirname(file), false);
			if (process.platform !== "win32") {
				fsSync.chmodSync(dir, 0o700);
				fsSync.chmodSync(path.dirname(file), 0o700);
			}
			wroteTemporary = true;
			fsSync.writeFileSync(
				temporary,
				JSON.stringify({ token, auth_method: "consumer", id_token_email: credentials.email }),
				{
					mode: 0o600,
					flag: "wx",
				},
			);
			fsSync.renameSync(temporary, file);
			wroteTemporary = false;
			// Check only local bytes; never send an identity-probing inference request.
			// The directory lock is still held, so these bytes are this caller's grant.
			if (!isStagedMatchSync(dir, file, token, credentials.email)) {
				throw new Error();
			}
		} finally {
			if (wroteTemporary) {
				try {
					fsSync.rmSync(temporary, { force: true });
				} catch {}
			}
			lock.release();
		}
	} catch (error) {
		if (options.signal?.aborted) throw error;
		if (error instanceof AIError.OAuthError && error.kind === "timeout") throw error;
		throw invalid("Could not stage the isolated Antigravity CLI account credentials");
	}
}

/** Bounded, secret-safe refresh; only known OAuth error codes reach callers. */
export async function refreshAgyCredentials(
	credentials: OAuthCredentials,
	signal?: AbortSignal,
	fetchImpl: FetchImpl = fetch,
): Promise<OAuthCredentials> {
	if (!nonempty(credentials.refresh) || credentials.refresh === REMOTE_REFRESH_SENTINEL) {
		throw invalid("Antigravity CLI refresh must be performed by the credential owner");
	}
	if (signal?.aborted) throw new AIError.LoginCancelledError("Antigravity CLI credential refresh cancelled");
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let response: Response;
	let body: Record<string, unknown> | undefined;
	try {
		response = await fetchImpl("https://oauth2.googleapis.com/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				client_id: AGY_OAUTH_CLIENT_ID,
				client_secret: CLIENT_SECRET,
				grant_type: "refresh_token",
				refresh_token: credentials.refresh,
			}),
			signal: requestSignal,
		});
		try {
			body = record(await response.json());
		} catch {
			// Preserve HTTP status for revocation/rate-limit classification even
			// when a proxy or the provider sends a non-JSON failure body.
			if (response.ok) throw new Error();
		}
		if (requestSignal.aborted) throw new Error();
	} catch {
		if (signal?.aborted) throw new AIError.LoginCancelledError("Antigravity CLI credential refresh cancelled");
		throw new AIError.OAuthError(
			timeout.aborted ? "Antigravity CLI credential refresh timed out" : "Antigravity CLI credential refresh failed",
			{ kind: timeout.aborted ? "timeout" : "token-refresh", provider: PROVIDER },
		);
	}
	if (!response.ok) {
		const code = body?.error;
		// Only authentication-status responses can revoke a grant. Transient
		// proxy/rate-limit responses may carry stale OAuth-shaped error bodies.
		const safeCode =
			(response.status === 400 || response.status === 401) &&
			(code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client")
				? code
				: undefined;
		throw new AIError.OAuthError(
			`Antigravity CLI credential refresh failed: HTTP ${response.status}${safeCode ? ` ${safeCode}` : ""}`,
			{ kind: "token-refresh", provider: PROVIDER, status: response.status },
		);
	}
	if (
		!nonempty(body?.access_token) ||
		typeof body?.expires_in !== "number" ||
		!Number.isFinite(body.expires_in) ||
		body.expires_in <= 0 ||
		body.expires_in > 365 * 24 * 60 * 60 ||
		(body.refresh_token !== undefined &&
			(!nonempty(body.refresh_token) || body.refresh_token === REMOTE_REFRESH_SENTINEL))
	) {
		throw invalid("Antigravity CLI credential refresh returned an invalid token response");
	}
	const nextIdentity = identity(body.id_token);
	if (credentials.accountId && nextIdentity.accountId && credentials.accountId !== nextIdentity.accountId) {
		throw invalid("Antigravity CLI credential refresh changed account identity");
	}
	return {
		...credentials,
		access: body.access_token,
		refresh: nonempty(body.refresh_token) ? body.refresh_token : credentials.refresh,
		expires: Date.now() + body.expires_in * 1000 - Math.min(EXPIRY_SKEW_MS, body.expires_in * 100),
		email: nextIdentity.email ?? credentials.email,
		accountId: nextIdentity.accountId ?? credentials.accountId,
	};
}
