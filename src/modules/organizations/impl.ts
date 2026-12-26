import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import type { OrganizationHosting } from "jive-abstract-abstraction";
import { modules } from "@/modules";
import type { ConvexServerChoice } from "@/modules/jive-server/interface";
import { OrganizationNotCreated, type IOrganizations } from "./interface";

const URL_VARIABLE = "CONVEX_SELF_HOSTED_URL";
const ADMIN_KEY_VARIABLE = "CONVEX_SELF_HOSTED_ADMIN_KEY";

/** An environment variable's value, or none when it is unset or blank. */
const variable = (name: string) =>
  e.pipe(
    e.Config.option(e.Config.String(name)),
    e.Effect.map(e.Option.filter((value) => value.trim() !== "")),
    // Not the config error, which may quote what it read.
    e.Effect.mapError(() => new OrganizationNotCreated({ reason: `${name} could not be read` })),
  );

export class OrganizationsImpl extends implementing(modules.organizations).uses(modules.daemonClient) implements IOrganizations {
  *create({ name, hosting }: { readonly name: string; readonly hosting: OrganizationHosting }): EffectGen<{ readonly url: string }, OrganizationNotCreated> {
    const convexServer = hosting === "managed" ? { hosting } : yield* this.selfHostedServer();
    return yield* e.pipe(
      e.Effect.gen(() => this.dependencies.daemonClient.createOrganization({ name, convexServer })),
      e.Effect.catchTags({
        DaemonNotRunning: ({ socketPath }) =>
          e.Effect.fail(new OrganizationNotCreated({ reason: `jive-daemon, which holds your session, is not running (nothing listens on ${socketPath})` })),
        DaemonRefused: ({ message }) => e.Effect.fail(new OrganizationNotCreated({ reason: message })),
        DaemonDidNotAnswer: ({ detail }) =>
          e.Effect.fail(new OrganizationNotCreated({ reason: `jive-daemon did not answer (${detail}), so whether ${name} was created is unknown` })),
      }),
    );
  }

  private *selfHostedServer(): EffectGen<Extract<ConvexServerChoice, { readonly hosting: "selfHosted" }>, OrganizationNotCreated> {
    const maybeUrl = yield* variable(URL_VARIABLE);
    const maybeAdminKey = yield* variable(ADMIN_KEY_VARIABLE);
    if (e.Option.isSome(maybeUrl) && e.Option.isSome(maybeAdminKey)) return { hosting: "selfHosted", url: maybeUrl.value, adminKey: maybeAdminKey.value };
    const missing = [...(e.Option.isNone(maybeUrl) ? [URL_VARIABLE] : []), ...(e.Option.isNone(maybeAdminKey) ? [ADMIN_KEY_VARIABLE] : [])];
    return yield* new OrganizationNotCreated({ reason: `set ${missing.join(" and ")} to your own Convex server's, as the convex CLI reads them` });
  }
}
