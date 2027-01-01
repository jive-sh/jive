import { interfaces } from "effective-modules";
import type { IAbstractCreateCode } from "./abstract-create-code/interface";
import type { IAbstractReleases } from "./abstract-releases/interface";
import type { IAbstracts } from "./abstracts/interface";
import type { IOrganizationKey } from "./organization-key/interface";
import type { IBrowser } from "./browser/interface";
import type { IBun } from "./bun/interface";
import type { ICommandEcho } from "./command-echo/interface";
import type { ICompletionCache } from "./completion-cache/interface";
import type { ICreateCache } from "./create-cache/interface";
import type { IDaemonClient } from "./daemon-client/interface";
import type { IExtensionDaemon } from "./extension-daemon/interface";
import type { IFirstCommit } from "./first-commit/interface";
import type { IGit } from "./git/interface";
import type { IGitHub } from "./github/interface";
import type { IInitialRepository } from "./initial-repository/interface";
import type { IJiveServer } from "./jive-server/interface";
import type { ILiveQuery } from "./live-query/interface";
import type { IMachineCheckIn } from "./machine-check-in/interface";
import type { IMachineIdentity } from "./machine-identity/interface";
import type { IMachineSignIn } from "./machine-sign-in/interface";
import type { INpmCredentialPoster } from "./npm-credential-poster/interface";
import type { IOrgConnectors } from "./org-connectors/interface";
import type { IOrganizations } from "./organizations/interface";
import type { IPipelineIdentity } from "./pipeline-identity/interface";
import type { IPrompt } from "./prompt/interface";
import type { IProvisioning } from "./provisioning/interface";
import type { ISession, ISignInPrompt, ISignInRoute } from "./session/interface";
import type { ISigningAgent } from "./signing-agent/interface";
import type { IStandardOutput } from "./standard-output/interface";
import type { IToolState } from "./tool-state/interface";

export enum Module {
  abstractCreateCode = "abstractCreateCode",
  abstractReleases = "abstractReleases",
  abstracts = "abstracts",
  organizationKey = "organizationKey",
  browser = "browser",
  bun = "bun",
  commandEcho = "commandEcho",
  completionCache = "completionCache",
  createCache = "createCache",
  daemonClient = "daemonClient",
  extensionDaemon = "extensionDaemon",
  firstCommit = "firstCommit",
  git = "git",
  github = "github",
  initialRepository = "initialRepository",
  jiveServer = "jiveServer",
  liveQuery = "liveQuery",
  machineCheckIn = "machineCheckIn",
  machineIdentity = "machineIdentity",
  machineSignIn = "machineSignIn",
  npmCredentialPoster = "npmCredentialPoster",
  orgConnectors = "orgConnectors",
  organizations = "organizations",
  pipelineIdentity = "pipelineIdentity",
  prompt = "prompt",
  provisioning = "provisioning",
  session = "session",
  signInPrompt = "signInPrompt",
  signInRoute = "signInRoute",
  signingAgent = "signingAgent",
  standardOutput = "standardOutput",
  toolState = "toolState",
}

export const modules = interfaces<
  Module,
  {
    [Module.abstractCreateCode]: IAbstractCreateCode;
    [Module.abstractReleases]: IAbstractReleases;
    [Module.abstracts]: IAbstracts;
    [Module.organizationKey]: IOrganizationKey;
    [Module.browser]: IBrowser;
    [Module.bun]: IBun;
    [Module.commandEcho]: ICommandEcho;
    [Module.completionCache]: ICompletionCache;
    [Module.createCache]: ICreateCache;
    [Module.daemonClient]: IDaemonClient;
    [Module.extensionDaemon]: IExtensionDaemon;
    [Module.firstCommit]: IFirstCommit;
    [Module.git]: IGit;
    [Module.github]: IGitHub;
    [Module.initialRepository]: IInitialRepository;
    [Module.jiveServer]: IJiveServer;
    [Module.liveQuery]: ILiveQuery;
    [Module.machineCheckIn]: IMachineCheckIn;
    [Module.machineIdentity]: IMachineIdentity;
    [Module.machineSignIn]: IMachineSignIn;
    [Module.npmCredentialPoster]: INpmCredentialPoster;
    [Module.orgConnectors]: IOrgConnectors;
    [Module.organizations]: IOrganizations;
    [Module.pipelineIdentity]: IPipelineIdentity;
    [Module.prompt]: IPrompt;
    [Module.provisioning]: IProvisioning;
    [Module.session]: ISession;
    [Module.signInPrompt]: ISignInPrompt;
    [Module.signInRoute]: ISignInRoute;
    [Module.signingAgent]: ISigningAgent;
    [Module.standardOutput]: IStandardOutput;
    [Module.toolState]: IToolState;
  }
>(Module);
