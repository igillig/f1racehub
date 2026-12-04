/**
 * Formula 1 account sign-in: the token the live timing feed asks for, without
 * copying it out of a browser every few days.
 *
 * The identity provider (PingOne, id.formula1.com) runs the username/password
 * step as a DaVinci flow. With PingOne's redirectless `response_mode=pi.flow`
 * every step is a JSON call (same flow FastF1 uses):
 *
 *   1. GET  account.formula1.com/scripts/main.min.js → client id + policy id
 *   2. GET  id.formula1.com/as/authorize            → the sign-in form + where to submit it
 *   3. POST <that url>                              → username + password → authorization code
 *   4. POST id.formula1.com/as/token                → access token (PKCE)
 *
 * The access token carries the F1 TV `subscriptionToken` claim, which is what
 * livetiming wants as Bearer (and what unlocks Position.z / CarData.z with a
 * Pro subscription). No refresh token is issued: when it is about to expire,
 * sign in again. Anything other than a plain success (wrong password, an extra
 * verification step, a bot check) aborts with the IdP's message — never
 * worked around.
 *
 * Credentials: F1_USERNAME (or F1_USER) + F1_PASSWORD. Without them the
 * manual F1_LIVETIMING_TOKEN is used as before.
 *
 * Log tag: [f1-auth]
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const TAG = "[f1-auth]";
const ACCOUNT_ORIGIN = "https://account.formula1.com";
const IDP_ORIGIN = "https://id.formula1.com";
const CONFIG_SCRIPT_URL = `${ACCOUNT_ORIGIN}/scripts/main.min.js`;
const AUTHORIZE_URL = `${IDP_ORIGIN}/as/authorize`;
const TOKEN_URL = `${IDP_ORIGIN}/as/token`;
const TIMEOUT_MS = 30_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

// Sign in again when the token has less than this left. Live sessions last
// hours and the feed is asked on every (re)connect, so renew well ahead.
const RENEW_MARGIN_MS = 12 * 60 * 60_000;
// After a failed sign-in, don't try again for this long: hammering the IdP
// with a wrong password is how accounts get locked.
const FAILURE_BACKOFF_MS = 30 * 60_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(
  path.dirname(process.env.DB_PATH || path.join(__dirname, "data", "f1-sessions.db")),
  "f1-token.json",
);

let cached = null; // { accessToken, subscriptionToken, expiresAt, obtainedAt }
let lastError = null;
let lastFailureAt = 0;
let inFlight = null;

function credentials() {
  const username = process.env.F1_USERNAME || process.env.F1_USER;
  const password = process.env.F1_PASSWORD;
  return username && password ? { username, password } : null;
}

/** Claims of a JWT, unverified (the API verifies the signature). */
function claimsOf(jwt) {
  try {
    return JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function fromAccessToken(accessToken) {
  const subscriptionToken = claimsOf(accessToken)?.subscriptionToken;
  if (typeof subscriptionToken !== "string" || !subscriptionToken) {
    throw new Error("the account has no F1 TV subscription token (is the subscription active?)");
  }
  const exp = Number(claimsOf(subscriptionToken)?.exp);
  if (!Number.isFinite(exp)) throw new Error("subscription token has no expiry");
  return {
    accessToken,
    subscriptionToken,
    expiresAt: exp * 1000,
    obtainedAt: Date.now(),
  };
}

function isFresh(token, margin = RENEW_MARGIN_MS) {
  return token && token.expiresAt - margin > Date.now();
}

// ── Cookie jar ───────────────────────────────────────────────────────────────
// The IdP ties the steps together through cookies.
function createJar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    store(res) {
      const list = res.headers.getSetCookie?.() ?? [];
      for (const raw of list) {
        const [pair] = raw.split(";");
        const eq = pair.indexOf("=");
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
  };
}

async function request(jar, url, init = {}) {
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      "User-Agent": USER_AGENT,
      "Accept-Language": "en-US,en;q=0.9",
      ...(jar.header() ? { Cookie: jar.header() } : {}),
      ...init.headers,
    },
  });
  jar.store(res);
  return res;
}

async function json(res, step) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${step}: HTTP ${res.status}, not JSON`);
  }
}

// ── The flow ─────────────────────────────────────────────────────────────────
async function fetchClientConfig(jar) {
  const res = await request(jar, CONFIG_SCRIPT_URL);
  if (!res.ok) throw new Error(`client config: HTTP ${res.status}`);
  const script = await res.text();
  // The client id and policy are app settings F1 may change; read them from
  // the public frontend instead of hard-coding them. The object is flat.
  const obj = script.match(/\bdavinci:\{([^}]*)\}/)?.[1];
  const field = (name) => obj?.match(new RegExp(`\\b${name}:"([^"]+)"`))?.[1];
  const clientId = field("clientId");
  const policyId = field("acrValues");
  if (!clientId || !policyId) throw new Error("client config: davinci object not found");
  return { clientId, policyId };
}

const b64url = (buf) => buf.toString("base64url");

async function signIn({ username, password }) {
  const jar = createJar();
  const { clientId, policyId } = await fetchClientConfig(jar);

  const codeVerifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(18));
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    response_mode: "pi.flow",
    scope: "openid",
    state,
    nonce: b64url(crypto.randomBytes(18)),
    code_challenge: b64url(crypto.createHash("sha256").update(codeVerifier).digest()),
    code_challenge_method: "S256",
    acr_values: policyId,
  });
  const sdk = { "X-Requested-With": "ping-sdk" };

  const formRes = await request(jar, `${AUTHORIZE_URL}?${params}`, { headers: sdk });
  if (!formRes.ok) throw new Error(`authorize: HTTP ${formRes.status}`);
  const form = await json(formRes, "authorize");
  const submitUrl = form?._links?.next?.href;
  const interactionId = form?.interactionId;
  if (!submitUrl || !interactionId || !form.id || !form.eventName) {
    throw new Error("authorize: unexpected sign-in form");
  }
  // Never send the password anywhere but the identity provider.
  if (!submitUrl.startsWith(`${IDP_ORIGIN}/`)) {
    throw new Error(`authorize: unexpected sign-in url ${new URL(submitUrl).origin}`);
  }

  const submitRes = await request(jar, submitUrl, {
    method: "POST",
    headers: { ...sdk, interactionId, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: form.id,
      eventName: form.eventName,
      interactionId,
      parameters: {
        eventType: "submit",
        data: { actionKey: "SIGNIN", formData: { username, password } },
      },
    }),
  });
  const result = await json(submitRes, "sign-in");
  if (result?.status !== "COMPLETED") {
    // Wrong credentials, an extra verification step, a bot check: the IdP's
    // own message, for a human to act on.
    throw new Error(`sign-in not completed: ${result?.message || result?.status || `HTTP ${submitRes.status}`}`);
  }
  const auth = result.authorizeResponse ?? {};
  if (auth.state !== state) throw new Error("sign-in: state mismatch");
  if (typeof auth.code !== "string" || !auth.code) throw new Error("sign-in: no authorization code");

  const tokenRes = await request(jar, TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: auth.code,
      code_verifier: codeVerifier,
    }),
  });
  const tokens = await json(tokenRes, "token");
  if (!tokenRes.ok || typeof tokens?.access_token !== "string") {
    throw new Error(`token: HTTP ${tokenRes.status}`);
  }
  return fromAccessToken(tokens.access_token);
}

// ── Storage ──────────────────────────────────────────────────────────────────
function readStored() {
  try {
    const data = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
    return typeof data?.accessToken === "string" ? fromStored(data) : null;
  } catch {
    return null;
  }
}

function fromStored(data) {
  try {
    return { ...fromAccessToken(data.accessToken), obtainedAt: data.obtainedAt ?? 0 };
  } catch {
    return null;
  }
}

function store(token) {
  try {
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(token), { mode: 0o600 });
  } catch (err) {
    console.warn(`${TAG} Could not store the token: ${err.message}`);
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

export function canSignIn() {
  return credentials() !== null;
}

/** True when a token can be had at all: credentials or a manual token. */
export function hasF1Credentials() {
  return canSignIn() || !!process.env.F1_LIVETIMING_TOKEN;
}

/**
 * The token for the feed, signing in when there is none or it is close to
 * expiring. Returns `{ token, subscriptionToken, source }` or null.
 *
 * `token` goes in the `authToken` query; `subscriptionToken` as Bearer.
 * From a sign-in both are the subscription token (see asFeedToken).
 * With a manual F1_LIVETIMING_TOKEN that is the browser's login-session JWT,
 * which carries the subscription token as a claim — same shape.
 */
export async function getFeedToken({ forceRenew = false } = {}) {
  const creds = credentials();
  if (creds) {
    if (!forceRenew) {
      if (!cached) cached = readStored();
      if (isFresh(cached)) return asFeedToken(cached, "sign-in");
    }
    const token = await renew(creds);
    if (token) return asFeedToken(token, "sign-in");
    // Sign-in failing: an older token still inside its expiry beats nothing.
    if (isFresh(cached, 60_000)) return asFeedToken(cached, "sign-in (stale)");
  }
  const manual = process.env.F1_LIVETIMING_TOKEN;
  if (manual) {
    const sub = claimsOf(manual)?.subscriptionToken;
    return { token: manual, subscriptionToken: typeof sub === "string" ? sub : null, source: "env" };
  }
  return null;
}

// The subscription token in both places: the access token that carries it
// expires after an hour, the subscription token after ~4 days, and the feed
// accepts the latter alone (verified: negotiate 200 with it as authToken and
// Bearer).
function asFeedToken(t, source) {
  return { token: t.subscriptionToken, subscriptionToken: t.subscriptionToken, source };
}

async function renew(creds) {
  if (inFlight) return inFlight;
  if (Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) return null;
  inFlight = (async () => {
    try {
      console.log(`${TAG} Signing in to the Formula 1 account...`);
      const token = await signIn(creds);
      cached = token;
      lastError = null;
      store(token);
      console.log(
        `${TAG} Signed in — token valid until ${new Date(token.expiresAt).toISOString()}`,
      );
      return token;
    } catch (err) {
      lastFailureAt = Date.now();
      // "fetch failed" alone says nothing: the cause (EAI_AGAIN, ECONNRESET,
      // a timeout) is what tells DNS from the network from F1.
      lastError = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
      console.error(
        `${TAG} Sign-in failed: ${lastError} — next attempt in ${FAILURE_BACKOFF_MS / 60000} min`,
      );
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** The feed rejected the token (401): drop it so the next call signs in. */
export function invalidateFeedToken() {
  if (!cached) return;
  cached = null;
  try {
    fs.unlinkSync(TOKEN_FILE);
  } catch {
    /* not stored */
  }
}

/** For /health — never the token itself. */
export function f1AuthStatus() {
  return {
    method: canSignIn() ? "sign-in" : process.env.F1_LIVETIMING_TOKEN ? "manual-token" : "none",
    expiresAt: cached ? new Date(cached.expiresAt).toISOString() : null,
    signedInAt: cached?.obtainedAt ? new Date(cached.obtainedAt).toISOString() : null,
    lastError,
  };
}
