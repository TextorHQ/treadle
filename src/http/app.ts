import type { IncomingMessage, ServerResponse } from "node:http";
import { Hono, type Context } from "hono";
import { esc, shell } from "./ui.js";
import { Refused, type Directory } from "../directory.js";
import type { TreadleProvider } from "../oidc/provider.js";
import type { Upstream } from "../upstream.js";
import type { EmailCode } from "../upstreams/email-code.js";
import { SELF_CLIENT_ID } from "./own-sign-in.js";

/** Asks for a work email, which says which company's sign-in to use, and says what the product will learn. */
const emailPage = (c: Context, uid: string, product: string, problem = "") =>
  shell(c, {
    title: "Sign in",
    kicker: `to ${product}`,
    status: problem ? 400 : 200,
    body: `<form method="post" action="/interaction/${esc(uid)}" class="stack">
  <div class="field"><label class="field-label" for="email">Work email</label>
  <input class="input" id="email" name="email" type="email" autocomplete="email" required autofocus${problem ? ' aria-describedby="problem"' : ""}>
  ${problem ? `<p class="field-error" id="problem" role="alert">${esc(problem)}</p>` : `<p class="field-hint">If your company has a sign-in, we send you to it. If not, we email you a code. Treadle never sees your password.</p>`}</div>
  <p><button class="button" type="submit">Continue</button></p>
</form>
<div class="note"><p class="note-title">What ${esc(product)} learns</p>
<p>Your name, your work email, and which organization you belong to. Not your roles: ${esc(product)} hears those from your admins, and you can see them on <a href="/account/">your account</a>.</p></div>`,
  });

/** Asks for the six-digit code. The same page follows every email, so it does not say who can sign in here. */
const codePage = (c: Context, uid: string, product: string, problem = "") =>
  shell(c, {
    title: "Check your email",
    kicker: `to ${product}`,
    status: problem ? 400 : 200,
    body: `<form method="post" action="/interaction/${esc(uid)}/code" class="stack">
  <div class="field"><label class="field-label" for="code">Six-digit code</label>
  <input class="input" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus${problem ? ' aria-describedby="problem"' : ""}>
  ${problem ? `<p class="field-error" id="problem" role="alert">${esc(problem)}</p>` : `<p class="field-hint">If this address can sign in here, we sent it a code. It works for 10 minutes, in this browser.</p>`}</div>
  <p><button class="button" type="submit">Sign in</button></p>
</form>
<form method="post" action="/interaction/${esc(uid)}/code/resend"><p><button class="button-quiet" type="submit">Send a new code</button>
<a href="/interaction/${esc(uid)}?change=1">Use another email</a></p></form>`,
  });

type Env = { Bindings: { incoming: IncomingMessage; outgoing: ServerResponse } };

/** Treadle's own pages: health, and the sign-in steps the OpenID Connect provider hands over. */
export function createApp(opts: {
  provider: TreadleProvider;
  directory: Directory;
  upstream: Upstream;
  /** Sign-in by a code sent by email, when mail is set up. */
  emailCode?: EmailCode;
  /** Products by client id, for saying who is asking. */
  clientNames: Map<string, string>;
}) {
  const { provider, directory, upstream, emailCode, clientNames } = opts;
  const app = new Hono<Env>();

  app.get("/healthz", (c) => c.json({ ok: true }));

  /** The product a sign-in is for, by its client's name. Treadle's own pages are just Treadle. */
  const productName = (details: { params: Record<string, unknown> }) => {
    const id = String(details.params.client_id ?? "");
    return id === SELF_CLIENT_ID ? "Treadle" : (clientNames.get(id) ?? id);
  };

  // Every product is a client Treadle's operator set up, so consent is given for the scopes asked.
  app.on(["GET", "POST"], "/interaction/:uid", async (c) => {
    const { incoming, outgoing } = c.env;
    const details = await provider.interactionDetails(incoming, outgoing);
    if (details.uid !== c.req.param("uid")) return c.text("This sign-in has expired. Start again.", 400);

    async function startUpstream(email: string) {
      try {
        return c.redirect(await upstream.start(details.uid, { email, product: productName(details) }));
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
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) return emailPage(c, details.uid, productName(details), "Enter your work email.");
      return startUpstream(email);
    }

    if (details.prompt.name === "login") {
      const email = typeof details.params.login_hint === "string" ? details.params.login_hint : "";
      if (!email || c.req.query("change")) return emailPage(c, details.uid, productName(details));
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

  // The code page. Like every interaction step, it needs the browser that started the interaction:
  // the provider's cookie is scoped to /interaction/<uid> and is SameSite=Lax, so a form posted from
  // another site carries no cookie, interactionDetails fails, and nothing happens.
  const codeStep = async (c: Context<Env>) => {
    if (!emailCode) return c.notFound();
    const { incoming, outgoing } = c.env;
    const details = await provider.interactionDetails(incoming, outgoing);
    if (details.uid !== c.req.param("uid") || details.prompt.name !== "login")
      return c.text("This sign-in has expired. Start again.", 400);
    return { details, product: productName(details), incoming, outgoing, emailCode };
  };

  app.get("/interaction/:uid/code", async (c) => {
    const step = await codeStep(c);
    return step instanceof Response ? step : codePage(c, step.details.uid, step.product);
  });

  app.post("/interaction/:uid/code", async (c) => {
    const step = await codeStep(c);
    if (step instanceof Response) return step;
    const { details, product, incoming, outgoing } = step;
    const form = await c.req.parseBody();
    const code = typeof form.code === "string" ? form.code.trim() : "";
    let signIn;
    try {
      if (!/^\d{6}$/.test(code)) throw new Refused("that code is wrong or has run out");
      signIn = await step.emailCode.verify(details.uid, code);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return codePage(c, details.uid, product, err.message);
    }
    let result;
    try {
      result = { login: { accountId: (await directory.signIn(signIn)).id } };
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      result = { error: "access_denied", error_description: err.message };
    }
    return c.redirect(await provider.interactionResult(incoming, outgoing, result, { mergeWithLastSubmission: false }));
  });

  app.post("/interaction/:uid/code/resend", async (c) => {
    const step = await codeStep(c);
    if (step instanceof Response) return step;
    await step.emailCode.resend(step.details.uid, step.product);
    return c.redirect(`/interaction/${step.details.uid}/code`);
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
