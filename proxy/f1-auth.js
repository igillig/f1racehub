// F1 account sign-in via PingOne's redirectless pi.flow + PKCE (the flow FastF1 uses).
// Any extra step (verification, bot check) aborts with the IdP's message; it is never worked around.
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

// Renew well ahead: a live session lasts hours and every reconnect needs the token.
const RENEW_MARGIN_MS = 12 * 60 * 60_000;
// Long backoff after a failed sign-in, so retries can't get the account locked.
const FAILURE_BACKOFF_MS = 30 * 60_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(
  path.dirname(process.env.DB_PATH || path.join(__dirname, "data", "f1-sessions.db")),
  "f1-token.json",
);

let cached = null;
let lastError = null;
let lastFailureAt = 0;
let inFlight = null;

function credentials() {
  const username = process.env.F1_USERNAME || process.env.F1_USER;
  const password = process.env.F1_PASSWORD;
  return username && password ? { username, password } : null;
}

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

async function fetchClientConfig(jar) {
  const res = await request(jar, CONFIG_SCRIPT_URL);
  if (!res.ok) throw new Error(`client config: HTTP ${res.status}`);
  const script = await res.text();
  // Client id and policy are read from F1's public frontend: they may change.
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

export function canSignIn() {
  return credentials() !== null;
}

export function hasF1Credentials() {
  return canSignIn() || !!process.env.F1_LIVETIMING_TOKEN;
}

export async function getFeedToken({ forceRenew = false } = {}) {
  const creds = credentials();
  if (creds) {
    if (!forceRenew) {
      if (!cached) cached = readStored();
      if (isFresh(cached)) return asFeedToken(cached, "sign-in");
    }
    const token = await renew(creds);
    if (token) return asFeedToken(token, "sign-in");
    if (isFresh(cached, 60_000)) return asFeedToken(cached, "sign-in (stale)");
  }
  const manual = process.env.F1_LIVETIMING_TOKEN;
  if (manual) {
    const sub = claimsOf(manual)?.subscriptionToken;
    return { token: manual, subscriptionToken: typeof sub === "string" ? sub : null, source: "env" };
  }
  return null;
}

// The feed accepts the subscription token alone (as authToken and as Bearer), and it outlives the access token.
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

export function invalidateFeedToken() {
  if (!cached) return;
  cached = null;
  try {
    fs.unlinkSync(TOKEN_FILE);
  } catch {
  }
}

export function f1AuthStatus() {
  return {
    method: canSignIn() ? "sign-in" : process.env.F1_LIVETIMING_TOKEN ? "manual-token" : "none",
    expiresAt: cached ? new Date(cached.expiresAt).toISOString() : null,
    signedInAt: cached?.obtainedAt ? new Date(cached.obtainedAt).toISOString() : null,
    lastError,
  };
}
