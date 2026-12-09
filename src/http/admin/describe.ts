import type { AuditEntry, Directory } from "../../directory.js";
import type { ScimFeed } from "../../scim/feed.js";

export interface Names {
  person: (id: string) => string;
  role: (id: string) => string;
  product: (id: string) => string;
  actor: (actor: string) => string;
}

/** Names for everything an organization's audit log can mention, deleted roles too. */
export async function namesFor(directory: Directory, feed: ScimFeed, orgId: string): Promise<Names> {
  const [people, roles, products] = await Promise.all([
    directory.people(orgId),
    directory.roleLabels(orgId),
    feed.products(orgId),
  ]);
  const emails = new Map(people.map((p) => [p.id, p.email]));
  const productNames = new Map(products.map((p) => [p.id, p.name]));
  // People are never deleted, so an id from outside the organization is a Treadle operator.
  const person = (id: string) => emails.get(id) ?? "a Treadle operator";
  return {
    person,
    role: (id) => roles.get(id) ?? "a role",
    product: (id) => productNames.get(id) ?? "a product",
    actor: (a) => (a.startsWith("directory:") ? "Directory" : a === "system" ? "Treadle" : person(a)),
  };
}

/** One audit row as a plain sentence, without who did it. */
export function describe(e: AuditEntry, n: Names): string {
  const d = e.detail as Record<string, string | string[] | undefined>;
  const who = typeof d.person === "string" ? n.person(d.person) : "";
  switch (e.action) {
    case "org.create":
      return "Made the organization";
    case "role.create":
      return `Added the role ${n.role(e.subject)}`;
    case "role.rename":
      return `Renamed ${d.from} to ${d.to}`;
    case "role.delete":
      return `Deleted the role ${n.role(e.subject)}`;
    case "role.grant":
      return `Gave ${n.role(e.subject)} to ${who}`;
    case "role.revoke":
      return `Took ${n.role(e.subject)} from ${who}`;
    case "person.create":
      return `Added ${d.email ?? n.person(e.subject)}${d.via === "directory" ? " from the directory" : d.via === "sign-in" ? " at first sign-in" : ""}`;
    case "person.sign_in":
      return d.via === "email" ? "Signed in with a code sent by email" : d.via === "company" ? "Signed in through the company" : "Signed in";
    case "person.sign_out":
      return `Signed ${n.person(e.subject)} out everywhere`;
    case "person.deactivate":
      return `Deactivated ${n.person(e.subject)}`;
    case "domain.claim":
      return `Started proving ${e.subject}`;
    case "domain.verify":
      return `Verified ${e.subject}`;
    case "org.link_workos":
      return "Linked company sign-in";
    case "directory.lost":
      return `Lost the directory, so ${Array.isArray(d.emptied) ? d.emptied.length : 0} of its roles hold nobody`;
    case "product.add":
      return `Connected ${d.name ?? n.product(e.subject)}`;
    case "product.token":
      return `Replaced the token for ${n.product(e.subject)}`;
    case "product.resend":
      return `Sent every role to ${n.product(e.subject)} again`;
    default:
      return e.action;
  }
}

/** The kinds of change the log can be filtered by. */
export const KINDS = [
  ["role.", "Roles"],
  ["person.", "People"],
  ["domain.", "Domains"],
  ["product.", "Products"],
  ["directory.", "Directory"],
] as const;
