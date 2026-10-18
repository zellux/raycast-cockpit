import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

// Claude Code keeps its claude.ai OAuth credentials in this keychain item. The access
// token only lasts a few hours and Claude Code refreshes it only while the CLI runs,
// so the dashboard refreshes it too and writes the new pair back for Claude Code to use.
const execFileAsync = promisify(execFile);
const SECURITY = "/usr/bin/security";
const KEYCHAIN_SERVICE = "Claude Code-credentials";
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OAUTH_TOKEN_URLS = ["https://platform.claude.com/v1/oauth/token", "https://console.anthropic.com/v1/oauth/token"];
const EXPIRY_MARGIN_MS = 5 * 60_000;

interface ClaudeOAuth {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
  [key: string]: unknown;
}

interface ClaudeCredentials {
  claudeAiOauth?: ClaudeOAuth;
  [key: string]: unknown;
}

interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

async function security(args: string[], timeout = 30_000): Promise<string> {
  // Generous timeout: the first read may wait on a macOS keychain access prompt.
  const { stdout } = await execFileAsync(SECURITY, args, { encoding: "utf8", timeout });
  return stdout;
}

async function readSecret(account: string): Promise<string> {
  return (await security(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"])).replace(/\n$/, "");
}

async function readCredentials(): Promise<{ account: string; secret: string; credentials: ClaudeCredentials }> {
  const attributes = await security(["find-generic-password", "-s", KEYCHAIN_SERVICE]);
  const account = attributes.match(/"acct"<blob>="([^"]*)"/)?.[1];
  if (!account) throw new Error("Claude Code keychain item has no account");
  const secret = await readSecret(account);
  return { account, secret, credentials: JSON.parse(secret) as ClaudeCredentials };
}

// `security -i` reads commands from stdin, which keeps the tokens out of process
// listings, but it rejects lines longer than about 4 KB. Larger items (Claude Code also
// stores MCP OAuth state here) go through argv, as Claude Code itself does.
const INTERACTIVE_LINE_LIMIT = 4000;

async function writeSecret(account: string, json: string): Promise<void> {
  const command = `add-generic-password -U -a "${account}" -s "${KEYCHAIN_SERVICE}" -X ${Buffer.from(json, "utf8").toString("hex")}\n`;
  if (command.length > INTERACTIVE_LINE_LIMIT) {
    try {
      await security(["add-generic-password", "-U", "-a", account, "-s", KEYCHAIN_SERVICE, "-w", json]);
    } catch (error) {
      // The failed command line holds the tokens, so never surface it.
      const code = (error as { code?: number | string }).code;
      throw new Error(`Keychain update failed with status ${code ?? "unknown"}`);
    }
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(SECURITY, ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
    let failed = false;
    const timer = setTimeout(() => child.kill(), 30_000);
    // `security -i` echoes a rejected command, tokens included, so only note that it failed.
    child.stderr.on("data", () => {
      failed = true;
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 && !failed) resolve();
      else reject(new Error(`Keychain update failed with status ${code ?? "unknown"}`));
    });
    child.stdin.end(command);
  });
}

// Claude Code depends on this item, so a write is only kept once it reads back intact;
// otherwise the value Claude Code wrote is put back.
async function writeCredentials(account: string, previousSecret: string, credentials: ClaudeCredentials) {
  const json = JSON.stringify(credentials);
  const readsBack = async (expected: string) => (await readSecret(account).catch(() => undefined)) === expected;
  await writeSecret(account, json).catch(() => undefined);
  if (await readsBack(json)) return;
  await writeSecret(account, previousSecret).catch(() => undefined);
  if (!(await readsBack(previousSecret))) throw new Error("Claude Code keychain item could not be restored");
  throw new Error("Keychain update did not read back; restored the previous credentials");
}

async function requestTokenRefresh(refreshToken: string): Promise<RawTokenResponse> {
  let lastError: Error | undefined;
  for (const url of OAUTH_TOKEN_URLS) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: OAUTH_CLIENT_ID }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return (await response.json()) as RawTokenResponse;
    lastError = new Error(`Claude token refresh failed with status ${response.status}`);
    // Only a missing endpoint is worth retrying elsewhere; anything else means the
    // refresh token itself was rejected.
    if (response.status !== 404 && response.status !== 405) break;
  }
  throw lastError ?? new Error("Claude token refresh failed");
}

async function refreshAccessToken(forceRefresh: boolean): Promise<string> {
  // Read fresh every time: Claude Code may have refreshed (and rotated) the tokens since.
  const { account, secret, credentials } = await readCredentials();
  const oauth = credentials.claudeAiOauth;
  if (!oauth?.accessToken) throw new Error("No Claude Code OAuth token in keychain");
  if (!forceRefresh && oauth.expiresAt && oauth.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return oauth.accessToken;
  if (!oauth.refreshToken) throw new Error("Claude Code OAuth token expired and has no refresh token");

  const token = await requestTokenRefresh(oauth.refreshToken);
  if (!token.access_token) throw new Error("Claude token refresh returned no access token");
  await writeCredentials(account, secret, {
    ...credentials,
    claudeAiOauth: {
      ...oauth,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? oauth.refreshToken,
      expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
      scopes: token.scope ? token.scope.split(" ") : oauth.scopes,
    },
  });
  return token.access_token;
}

let pendingToken: Promise<string> | undefined;

export function getClaudeAccessToken(forceRefresh = false): Promise<string> {
  // Concurrent callers share one refresh so a rotated refresh token is never sent twice.
  pendingToken ??= refreshAccessToken(forceRefresh).finally(() => {
    pendingToken = undefined;
  });
  return pendingToken;
}
