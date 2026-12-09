import type { SignIn } from "./directory.js";

/**
 * Where a person proves who they are: their company's provider through WorkOS, or a code sent by email.
 * Treadle never trusts an upstream for roles, only for who signed in.
 */
export interface Upstream {
  /** The address to send the person to. `state` must come back unchanged to /sso/callback. */
  start(state: string, hint: { email?: string; orgId?: string; product?: string }): Promise<string>;
  /** Reads the upstream's answer from the callback's query and says who signed in. */
  finish(query: URLSearchParams): Promise<SignIn>;
}
