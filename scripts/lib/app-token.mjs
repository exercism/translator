// app-token: the Exercism i18n GitHub App's token for exercism/i18n, kept fresh
// for the two unattended scripts.
//
// scripts/run-issue.mjs and scripts/catch-up.mjs push, comment and label at
// the end of a run, and a run can translate for well over an hour. An
// installation token lasts an hour, so a token minted when the run starts can
// expire before the push, and the run's translations are then lost with the
// runner. So when the workflow gives a script the app's id and private key
// (EXERCISM_I18N_APP_ID and EXERCISM_I18N_APP_PRIVATE_KEY), this mints the
// token itself, and mints a new one whenever the current one has less than
// REFRESH_MINUTES left. The token is limited to exercism/i18n with Contents and
// Issues write, the same as the workflows' own mints.
//
// Without the key, as when a session runs scripts/work-issue.mjs, the push
// uses EXERCISM_I18N_PUSH_TOKEN and gh keeps whatever login it has.
//
// The private key is taken out of the environment as this module loads, so no
// process the scripts start (translate.mjs, git, gh, the checker) can read it.
// A token is minted by a child node process, because every caller is
// synchronous. The child gets a short-lived JWT on stdin, and never the key.

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";

const APP_ID = process.env.EXERCISM_I18N_APP_ID || "";
const PRIVATE_KEY = process.env.EXERCISM_I18N_APP_PRIVATE_KEY || "";
delete process.env.EXERCISM_I18N_APP_PRIVATE_KEY;

export const REFRESH_MINUTES = 15;
export const PERMISSIONS = Object.freeze({ contents: "write", issues: "write" });

const SELF = fileURLToPath(import.meta.url);
const API = process.env.GITHUB_API_URL || "https://api.github.com";

const issued = new Set([process.env.EXERCISM_I18N_PUSH_TOKEN].filter(Boolean));
let current = null;

const base64url = (data) => Buffer.from(data).toString("base64url");

/** The JWT that authenticates as the app, valid for ten minutes. Pure apart from the signing. */
export function appJwt(appId, privateKey, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  // Backdated a minute, as GitHub advises, in case the runner's clock is ahead.
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: String(appId) }));
  const signature = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

/** Whether a token minted earlier should be replaced before it is used. Pure. */
export function needsRefresh(token, now = Date.now()) {
  return !token || token.expiresAt - now < REFRESH_MINUTES * 60 * 1000;
}

/** The body of the request that mints a token for one repo. Pure. */
export function tokenRequest(repo) {
  return { repositories: [repo.split("/")[1]], permissions: { ...PERMISSIONS } };
}

/** Whether this process holds the app's key, and so mints its own tokens. */
export const mintsTokens = () => Boolean(APP_ID && PRIVATE_KEY);

/**
 * A token for exercism/i18n with at least REFRESH_MINUTES left, or the best
 * one there is. A failed mint is printed and the previous token is returned,
 * so a call that needs it fails with GitHub's own error. Never throws.
 */
export function i18nToken() {
  const repo = config().github.i18n_repo;
  if (!mintsTokens()) return process.env.EXERCISM_I18N_PUSH_TOKEN || "";
  if (needsRefresh(current)) {
    const minted = mint(repo);
    if (minted.ok) {
      current = minted.token;
      issued.add(current.token);
    } else {
      console.error(`error: could not mint a token for ${repo}: ${minted.error}`);
    }
  }
  return current?.token ?? "";
}

/** The environment for a gh call against exercism/i18n, with a fresh token when this process mints them. */
export function githubEnv() {
  return mintsTokens() ? { ...process.env, GH_TOKEN: i18nToken() } : process.env;
}

/** Text with every token this process has held taken out. */
export function scrubTokens(text) {
  let out = String(text ?? "");
  for (const token of issued) out = out.split(token).join("***");
  return out;
}

function mint(repo) {
  let jwt;
  try {
    jwt = appJwt(APP_ID, PRIVATE_KEY);
  } catch (error) {
    return { ok: false, error: `the private key could not sign: ${error.message}` };
  }
  const child = spawnSync(process.execPath, [SELF, "--mint"], {
    input: JSON.stringify({ jwt, repo }),
    encoding: "utf8",
    timeout: 60 * 1000,
    env: { PATH: process.env.PATH ?? "", GITHUB_API_URL: API }
  });
  if (child.status !== 0) return { ok: false, error: (child.stderr || child.error?.message || `exit ${child.status}`).trim().split("\n").pop() };
  const { token, expiresAt } = JSON.parse(child.stdout);
  return { ok: true, token: { token, expiresAt } };
}

// ------------------------------------------------- the child that mints ----

async function mintFromStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { jwt, repo } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${jwt}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "exercism-translator" };

  const found = await fetch(`${API}/repos/${repo}/installation`, { headers });
  if (!found.ok) throw new Error(`HTTP ${found.status} finding the app's installation on ${repo}`);
  const { id } = await found.json();

  const response = await fetch(`${API}/app/installations/${id}/access_tokens`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(tokenRequest(repo)) });
  if (!response.ok) throw new Error(`HTTP ${response.status} minting a token for ${repo}`);
  const { token, expires_at: expiresAt } = await response.json();
  process.stdout.write(JSON.stringify({ token, expiresAt: Date.parse(expiresAt) }));
}

if (process.argv[1] === SELF && process.argv[2] === "--mint") {
  mintFromStdin().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
