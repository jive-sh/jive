import * as e from "effect";

export const CiSessionReply = e.Schema.Struct({
  status: e.Schema.Literal("authenticated"),
  sessionToken: e.Schema.String.check(e.Schema.isPattern(/^jive_org_ci\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)),
  expiresAt: e.Schema.Int,
  kind: e.Schema.Literals(["job", "ci-job"]),
  holder: e.Schema.String.check(e.Schema.isPattern(/^(?:ci-job|repository):[1-9]\d*$/)),
});

/** The trusted reusable workflow pins this deployment independently of the checkout. Never follow a URL returned by the exchange. */
export const isCiDeploymentUrl = (url: string): boolean => /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/.test(url);

export function ciDeployment(httpOrigin: string): e.Option.Option<string> {
  if (!httpOrigin.endsWith(".convex.site")) return e.Option.none();
  const url = httpOrigin.replace(/\.convex\.site$/, ".convex.cloud");
  return isCiDeploymentUrl(url) ? e.Option.some(url) : e.Option.none();
}

export const CI_SESSION_PATH = "/ci/session";
