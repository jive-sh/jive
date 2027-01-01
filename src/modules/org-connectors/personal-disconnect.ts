import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { IOSPlatform } from "jive-abstract-library";
import type { OrganizationDisconnectReview } from "@/modules/jive-server/disconnect-review";
import { JiveServerRefused, type IJiveServer, type Session } from "@/modules/jive-server/interface";
import { isCiContext } from "@/modules/session/ci-context";
import type { ISession } from "@/modules/session/interface";
import type { DisconnectAccess, DisconnectOperations, RemovalTarget } from "./disconnect-operations";
import { CONNECTOR_PACKAGE_PREFIX } from "./schema-args";

type Binding = {
  readonly organization: string;
  readonly personal: string;
  readonly review: OrganizationDisconnectReview;
  readonly connectors: DisconnectAccess["catalog"]["connectors"];
};

function invalid() {
  return new JiveServerRefused({
    call: "connectors:discover",
    reason: "Could not verify personal access to this connector. Sign in as an owner and review it again.",
  });
}

const refused = { status: "refused", reason: "The organization declined the request." } as const;
const isPersonal = (session: Session) => !("organization" in session || "url" in session) && session.sessionToken.trim() !== "";

/** Allocate once per reviewDisconnect call. Never share a review between commands or retain it on a service layer. */
export class PersonalDisconnectOperations implements DisconnectOperations {
  private maybeBinding = e.Option.none<Binding>();

  constructor(
    private readonly sessions: ISession,
    private readonly os: IOSPlatform,
    private readonly server: IJiveServer,
  ) {}

  private *personalSession(organization: string): EffectGen<e.Option.Option<Session>> {
    if (e.Option.isSome(yield* this.sessions.currentCiJob(organization)) || (yield* isCiContext(this.os, this.sessions))) {
      return e.Option.none();
    }
    return e.Option.filter(yield* this.sessions.currentUser(), isPersonal);
  }

  *access(organization: string): ReturnType<DisconnectOperations["access"]> {
    const maybePrevious = this.maybeBinding;
    this.maybeBinding = e.Option.none();
    const maybeStored = yield* this.personalSession(organization);
    if (e.Option.isNone(maybeStored)) return e.Option.none();
    const personal = maybeStored.value.sessionToken;
    if (e.Option.isSome(maybePrevious)) {
      if (maybePrevious.value.personal !== personal || maybePrevious.value.organization !== organization) return e.Option.none();
    }

    // A saved personal expiry can be stale. Only the live account check establishes the current expiry.
    const maybeChecked = yield* e.pipe(
      e.Effect.gen(() => this.sessions.checkWithServer(maybeStored.value, { renew: false })),
      e.Effect.mapError(invalid),
    );
    if (e.Option.isNone(maybeChecked)) return e.Option.none();
    const { session } = maybeChecked.value;
    if (!isPersonal(session) || session.sessionToken !== personal) return e.Option.none();
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= (yield* e.Clock.currentTimeMillis)) return e.Option.none();
    if (!e.Option.exists(yield* this.personalSession(organization), (current) => current.sessionToken === personal)) return e.Option.none();

    const review = e.Option.isSome(maybePrevious) ? maybePrevious.value.review : this.server.connectorDisconnectReview(session, organization);
    const { organizations, catalog } = yield* review.access();
    const connectors = catalog.connectors.map(({ connector, mount }) => ({ connector, mount }));
    this.maybeBinding = e.Option.some({ personal, organization, review, connectors });
    const access = { organization: catalog.organization, canManage: catalog.canManage, connectors };
    return e.Option.some({ callerKind: "user", session: { ...session }, organizations, catalog: access });
  }

  private *selection(organization: string, session: Session, requested: RemovalTarget) {
    const maybeBinding = this.maybeBinding;
    if (e.Option.isNone(maybeBinding) || !isPersonal(session) || maybeBinding.value.organization !== organization) return yield* invalid();
    if (maybeBinding.value.personal !== session.sessionToken || !Number.isFinite(session.expiresAt)) return yield* invalid();
    if (session.expiresAt <= (yield* e.Clock.currentTimeMillis)) return yield* invalid();
    const { review, connectors, personal } = maybeBinding.value;
    if (!e.Option.exists(yield* this.personalSession(organization), (current) => current.sessionToken === personal)) return yield* invalid();
    const name = requested.connector.toLowerCase();
    const matches = connectors.filter(({ connector, mount }) => {
      return mount === requested.connector || connector === name || CONNECTOR_PACKAGE_PREFIX + connector === name;
    });
    const maybeInstalled = e.Array.head(matches);
    if (matches.length !== 1 || e.Option.isNone(maybeInstalled)) return yield* invalid();
    const target = { ...requested, connector: maybeInstalled.value.connector };
    return { review, target };
  }

  *preview({ organization, session, target }: Parameters<DisconnectOperations["preview"]>[0]): ReturnType<DisconnectOperations["preview"]> {
    const selected = yield* this.selection(organization, session, target);
    const reply = yield* selected.review.preview(selected.target);
    if (reply.status === "refused") return refused;
    // The transport checked the canonical echo. The orchestration independently checks the person's original spelling.
    return { ...reply, target: { ...target } };
  }

  *execute(input: Parameters<DisconnectOperations["execute"]>[0]): ReturnType<DisconnectOperations["execute"]> {
    const { organization, session, target, expectedMount, expectedPackageName } = input;
    const expectedConnectionIds = [...input.expectedConnectionIds];
    const selected = yield* this.selection(organization, session, target);
    this.maybeBinding = e.Option.none();
    const reply = yield* selected.review.execute({ target: selected.target, expectedMount, expectedPackageName, expectedConnectionIds });
    if (reply.status === "unknown") {
      return yield* new JiveServerRefused({
        call: "connectors:executeDisconnect",
        reason: "The disconnect outcome is unknown. Check the connector and review a fresh preview.",
      });
    }
    if (reply.status === "refused") return refused;
    if (reply.status === "disconnected") return { ...reply, target: { ...target } };
    return { ...reply, target: { ...target }, reason: "The organization could not complete this disconnect." };
  }
}
