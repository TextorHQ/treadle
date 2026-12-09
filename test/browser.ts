/** A small browser for tests: keeps cookies, follows redirects, and fills Treadle's work-email page. */
export class Browser {
  jar = new Map<string, string>();
  constructor(private email: string) {}

  private cookies() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private keep(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const [k, ...v] = pair!.split("=");
      const expired = attrs.some((a) => /max-age=0/i.test(a)) || v.join("=") === "";
      if (expired) this.jar.delete(k!.trim());
      else this.jar.set(k!.trim(), v.join("="));
    }
  }

  /** Follows redirects to the final page. Stops early at an address that starts with `until`. */
  async go(url: string, init: RequestInit = {}, until?: string): Promise<{ url: string; status: number; html: string }> {
    let res = await fetch(url, { ...init, redirect: "manual", headers: { ...init.headers, cookie: this.cookies() } });
    for (let i = 0; i < 20; i++) {
      this.keep(res);
      const next = res.headers.get("location");
      if (!next) break;
      url = new URL(next, url).toString();
      if (until && url.startsWith(until)) return { url, status: res.status, html: "" };
      res = await fetch(url, { redirect: "manual", headers: { cookie: this.cookies() } });
    }
    const html = await res.text();
    const form = /<form method="post" action="(\/interaction\/[^"]+)"/.exec(html);
    if (form && html.includes('name="email"')) {
      return this.go(
        new URL(form[1]!, url).toString(),
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ email: this.email }),
        },
        until,
      );
    }
    return { url, status: res.status, html };
  }

  /** Posts a form the way a page would, with the CSRF value from `page`. */
  post(url: string, page: string, fields: Record<string, string>) {
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";
    return this.go(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, ...fields }),
    });
  }
}
