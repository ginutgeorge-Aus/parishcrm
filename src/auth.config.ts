import type { NextAuthConfig } from "next-auth"
import type { UserRole } from "@/lib/generated/prisma/enums"
import { SESSION_MAX_AGE_SECONDS } from "@/lib/sessionWindows"

// Lean auth config (callbacks only, no Prisma/bcrypt). Used by middleware for JWT validation only;
// middleware runs on the Node runtime (see src/middleware.ts).
export const authConfig: NextAuthConfig = {
  providers: [],
  pages: { signIn: "/login" },
  // 7-day cookie life, matching auth.ts. Without it the middleware instance re-issues the cookie
  // with NextAuth's 30-day default (AUD-1-06). Shorter windows are enforced in jwtCallback
  // (src/lib/sessionJwt.ts), which both auth.ts and middleware.ts add to this config.
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE_SECONDS },
  callbacks: {
    // Copy role + id from the JWT onto req.auth.user for middleware. The token
    // is written by jwtCallback (src/lib/sessionJwt.ts, DB access), which
    // middleware.ts adds alongside this callback; NextAuth's default session shaping drops
    // custom claims — so without this, `req.auth.user.role` is undefined in
    // middleware and the EVENT_ORGANISER confinement never fires. Mirrors the
    // session callback in auth.ts.
    session({ session, token }) {
      if (session.user) {
        if (token.role) session.user.role = token.role as UserRole
        if (token.id) session.user.id = token.id as string
      }
      return session
    },
  },
  // Hard-force Secure session cookies in production (AUDIT-011). NextAuth
  // otherwise infers this from the AUTH_URL protocol, so a misconfigured http://
  // AUTH_URL would issue session cookies without the Secure flag / __Secure-
  // prefix. No opt-out: browsers accept Secure cookies on http://localhost.
  useSecureCookies: process.env.NODE_ENV === "production",
  // No `callbacks.authorized` here: middleware.ts wraps `auth()` in its
  // own callback (`auth((req) => {...})`), so NextAuth only consults
  // `authorized`'s return value when it's a Response — a plain boolean is
  // silently discarded and never gates access. The real gate is
  // middleware.ts's own `!req.auth?.user && !isPublicPath(pathname)` check.
}
