import "dotenv/config";
import { canSignIn, getFeedToken, f1AuthStatus } from "../f1-auth.js";

if (!canSignIn()) {
  console.error("Set F1_USERNAME (or F1_USER) and F1_PASSWORD first.");
  process.exit(1);
}

const token = await getFeedToken({ forceRenew: true });
const status = f1AuthStatus();
if (!token || token.source !== "sign-in") {
  console.error(`Sign-in failed: ${status.lastError ?? "unknown error"}`);
  process.exit(1);
}

const claims = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
const outer = claims(token.token);
const sub = claims(token.subscriptionToken);
const iso = (s) => (s ? new Date(s * 1000).toISOString() : "—");
console.log("Signed in.");
console.log(`  access token expires:       ${iso(outer.exp)}`);
console.log(`  subscription token expires: ${iso(sub.exp)}`);
console.log(`  subscription claims:        ${Object.keys(sub).join(", ")}`);
for (const key of ["SubscriptionStatus", "subscriptionStatus", "SubscribedProduct", "subscribedProduct"]) {
  if (sub[key] != null) console.log(`  ${key}: ${sub[key]}`);
}
process.exit(0);
