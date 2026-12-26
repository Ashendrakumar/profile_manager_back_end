// Token (JWT) authentication for the chatbot.
//
// Your app's backend issues a JWT when someone logs in, e.g.
//   jwt.sign({ role: "admin" }, JWT_SECRET, { expiresIn: "8h" })
//   jwt.sign({ role: "user", profileId: 2 }, JWT_SECRET, { expiresIn: "8h" })
// and the page gives it to the widget (window.CHATBOT_TOKEN or AppChat.setToken).
//
// Who sees what:
//   admin token  -> scope "all"    : every profile
//   user token   -> scope "own"    : only the profile whose id matches the token's profileId
//   no token     -> scope "public" : only PUBLIC_FIELDS of each profile (if PUBLIC_FIELDS is set)
//   auth not configured            : scope "all" for everyone (development only)

import { jwtVerify, createRemoteJWKSet, importSPKI } from "jose";

const list = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

export const authConfig = {
  secret: process.env.JWT_SECRET || "", // HS256 shared secret (same one your backend signs with)
  publicKey: (process.env.JWT_PUBLIC_KEY || "").replace(/\\n/g, "\n"), // or an RS256/ES256 public key (PEM)
  jwksUrl: process.env.JWT_JWKS_URL || "", // or a JWKS URL (Auth0, Clerk, Firebase, Cognito, Keycloak...)
  alg: process.env.JWT_ALG || "RS256", // algorithm for JWT_PUBLIC_KEY
  issuer: process.env.JWT_ISSUER || undefined,
  audience: process.env.JWT_AUDIENCE || undefined,

  roleClaim: process.env.ROLE_CLAIM || "role", // dotted paths allowed, e.g. "app_metadata.role"
  profileIdClaim: process.env.PROFILE_ID_CLAIM || "profileId", // falls back to "sub"
  adminRoles: list(process.env.ADMIN_ROLES || "admin").map((r) => r.toLowerCase()),
  userRoles: list(process.env.USER_ROLES || "user").map((r) => r.toLowerCase()),

  publicFields: list(process.env.PUBLIC_FIELDS), // e.g. "name,role,city,skills"
  publicAccess: process.env.PUBLIC_ACCESS !== "false",
};

export const authEnabled = Boolean(authConfig.secret || authConfig.publicKey || authConfig.jwksUrl);

if (!authEnabled) {
  console.warn("⚠ No JWT_SECRET / JWT_PUBLIC_KEY / JWT_JWKS_URL set: everyone gets ALL data. Use this only for local testing.");
} else if (authConfig.secret && authConfig.secret.length < 32) {
  console.warn("⚠ JWT_SECRET is short. Use at least 32 random characters.");
}

export class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let keyPromise = null;
function getKey() {
  if (!keyPromise) {
    if (authConfig.jwksUrl) keyPromise = Promise.resolve(createRemoteJWKSet(new URL(authConfig.jwksUrl)));
    else if (authConfig.publicKey) keyPromise = importSPKI(authConfig.publicKey, authConfig.alg);
    else keyPromise = Promise.resolve(new TextEncoder().encode(authConfig.secret));
  }
  return keyPromise;
}

function allowedAlgorithms() {
  if (authConfig.jwksUrl) return ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"];
  if (authConfig.publicKey) return [authConfig.alg];
  return ["HS256", "HS384", "HS512"];
}

function getClaim(payload, path) {
  return path.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), payload);
}

function tokenFrom(req) {
  const h = req.get("authorization") || "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

/** Who is asking? Returns { role, scope, key, profileId? } or throws AuthError. */
export async function getPrincipal(req) {
  if (!authEnabled) return { role: "open", scope: "all", key: "open" };

  const token = tokenFrom(req);
  if (!token) {
    if (authConfig.publicAccess && authConfig.publicFields.length) return { role: "public", scope: "public", key: "public" };
    throw new AuthError(401, "login_required", "Please log in to use the assistant.");
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(token, await getKey(), {
      algorithms: allowedAlgorithms(),
      issuer: authConfig.issuer,
      audience: authConfig.audience,
    }));
  } catch (err) {
    const expired = err?.code === "ERR_JWT_EXPIRED";
    throw new AuthError(401, expired ? "token_expired" : "invalid_token", expired ? "Your login has expired. Please sign in again." : "Invalid login token.");
  }

  const raw = getClaim(payload, authConfig.roleClaim);
  const roles = (Array.isArray(raw) ? raw : [raw]).filter((r) => r != null).map((r) => String(r).toLowerCase());

  if (roles.some((r) => authConfig.adminRoles.includes(r))) {
    return { role: "admin", scope: "all", key: `admin:${payload.sub ?? ""}` };
  }
  if (roles.some((r) => authConfig.userRoles.includes(r))) {
    const pid = getClaim(payload, authConfig.profileIdClaim) ?? payload.sub;
    if (pid === undefined || pid === null || pid === "") {
      throw new AuthError(403, "no_profile_id", `The token has no ${authConfig.profileIdClaim} (or sub) claim.`);
    }
    return { role: "user", scope: "own", profileId: String(pid), key: `user:${pid}` };
  }
  throw new AuthError(403, "role_not_allowed", "Your account role can't use the assistant.");
}
