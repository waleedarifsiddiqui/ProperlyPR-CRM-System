import { handlers } from "@/server/auth";

// Auth.js routes: /api/auth/signin, /api/auth/callback/google (the redirect URI
// registered with Google), /api/auth/session, /api/auth/signout, ...
export const { GET, POST } = handlers;
