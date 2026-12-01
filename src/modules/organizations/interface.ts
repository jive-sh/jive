import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { OrganizationHosting } from "jive-abstract-abstraction";

/** The organization was not created, or jive can't tell whether it was; `reason` says which and never holds a key. */
export class OrganizationNotCreated extends e.Data.TaggedError("OrganizationNotCreated")<{ readonly reason: string }> {}

/** Creating a Jive organization as the person, for an abstract's post-template hook (jive-abstract-abstraction's `JiveAccount`). */
export interface IOrganizations {
  /**
   * Creates the organization and its Convex server through `jive-daemon`, which holds the person's session. A
   * self-hosted server's address and admin key come from `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY`,
   * the variables the `convex` CLI reads, so the key is never a flag or an answer typed into a terminal. Fails before
   * asking when either is missing.
   */
  create(organization: { readonly name: string; readonly hosting: OrganizationHosting }): EffectGen<{ readonly url: string }, OrganizationNotCreated>;
}
