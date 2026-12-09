import type { IncomingMessage, ServerResponse } from "node:http";
import { Hono } from "hono";
import { Refused, type Directory } from "../directory.js";
import type { TreadleProvider } from "../oidc/provider.js";
import type { Upstream } from "../upstream.js";

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Asks for a work email, which says which company's sign-in to use. */
const emailPage = (uid: string, problem = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title></head>
<body><main>
<h1>Sign in</h1>
<form method="post" action="/interaction/${escape(uid)}">
<label for="email">Work email</label>
<input id="email" name="email" type="email" autocomplete="email" required autofocus>
${problem ? `<p role="alert">${escape(problem)}</p>` : ""}
<button type="submit">Continue</button>
</form>
</main></body></html>`;

type Env = { Bindings: { incoming: IncomingMessage; outgoing: ServerResponse } };

/** Treadle's own pages: health, and the sign-in steps the OpenID Connect provider hands over. */
export function createApp(opts: { provider: TreadleProvider; directory: Directory; upstream: Upstream }) {
  const { provider, directory, upstream } = opts;
  const app = new Hono<Env>();

  app.get("/healthz", (c) => c.json({ ok: true }));

  // Every product is a client Treadle's operator set up, so consent is given for the scopes asked.
  app.on(["GET", "POST"], "/interaction/:uid", async (c) => {
    const { incoming, outgoing } = c.env;
    const details = await provider.interactionDetails(incoming, outgoing);
    if (details.uid !== c.req.param("uid")) return c.text("This sign-in has expired. Start again.", 400);

    async function startUpstream(email: string) {
      try {
        return c.redirect(await upstream.start(details.uid, { email }));
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        const result = { error: "access_denied", error_description: err.message };
        return c.redirect(await provider.interactionResult(incoming, outgoing, result, { mergeWithLastSubmission: false }));
      }
    }

    if (c.req.method === "POST") {
      if (details.prompt.name !== "login") return c.text("This sign-in has expired. Start again.", 400);
      const form = await c.req.parseBody();
      const email = typeof form.email === "string" ? form.email.trim() : "";
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) return c.html(emailPage(details.uid, "Enter your work email."), 400);
      return startUpstream(email);
    }

    if (details.prompt.name === "login") {
      const email = typeof details.params.login_hint === "string" ? details.params.login_hint : "";
      if (!email) return c.html(emailPage(details.uid));
      return startUpstream(email);
    }

    if (details.prompt.name === "consent") {
      const accountId = details.session?.accountId;
      if (!accountId) return c.text("This sign-in has expired. Start again.", 400);
      const grant = details.grantId
        ? await provider.Grant.find(details.grantId)
        : new provider.Grant({ accountId, clientId: String(details.params.client_id) });
      if (!grant) return c.text("This sign-in has expired. Start again.", 400);
      const missing = details.prompt.details as {
        missingOIDCScope?: string[];
        missingOIDCClaims?: string[];
        missingResourceScopes?: Record<string, string[]>;
      };
      if (missing.missingOIDCScope) grant.addOIDCScope(missing.missingOIDCScope.join(" "));
      if (missing.missingOIDCClaims) grant.addOIDCClaims(missing.missingOIDCClaims);
      for (const [indicator, scopes] of Object.entries(missing.missingResourceScopes ?? {}))
        grant.addResourceScope(indicator, scopes.join(" "));
      const grantId = await grant.save();
      return c.redirect(await provider.interactionResult(incoming, outgoing, { consent: { grantId } }));
    }

    return c.text(`Unknown sign-in step: ${details.prompt.name}`, 400);
  });

  // Upstreams come back to one fixed address, carrying the interaction's uid as state.
  app.get("/sso/callback", (c) => {
    const query = new URL(c.req.url).searchParams;
    const state = query.get("state");
    if (!state || !/^[\w-]+$/.test(state)) return c.text("This sign-in has expired. Start again.", 400);
    return c.redirect(`/interaction/${state}/finish?${query}`);
  });

  app.get("/interaction/:uid/finish", async (c) => {
    const { incoming, outgoing } = c.env;
    const details = await provider.interactionDetails(incoming, outgoing);
    if (details.uid !== c.req.param("uid")) return c.text("This sign-in has expired. Start again.", 400);
    let result;
    try {
      const person = await directory.signIn(await upstream.finish(new URL(c.req.url).searchParams));
      result = { login: { accountId: person.id } };
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      result = { error: "access_denied", error_description: err.message };
    }
    return c.redirect(await provider.interactionResult(incoming, outgoing, result, { mergeWithLastSubmission: false }));
  });

  return app;
}
