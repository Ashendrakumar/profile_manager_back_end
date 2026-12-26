// Make test tokens (for local testing only — in production your app's backend issues them).
//   JWT_SECRET=... node make-token.js admin
//   JWT_SECRET=... node make-token.js user 2        (user whose profile id is 2)
//   JWT_SECRET=... node make-token.js user 2 1m     (expires in 1 minute)
import { SignJWT } from "jose";

const [role = "user", profileId, expires = "8h"] = process.argv.slice(2);
const secret = process.env.JWT_SECRET;
if (!secret) { console.error("Set JWT_SECRET first"); process.exit(1); }

const claims = { role };
if (profileId !== undefined) claims.profileId = profileId;

const token = await new SignJWT(claims)
  .setProtectedHeader({ alg: "HS256" })
  .setSubject(profileId ? `profile-${profileId}` : role)
  .setIssuedAt()
  .setExpirationTime(expires)
  .sign(new TextEncoder().encode(secret));

console.log(token);
