import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { DaemonRequest, DaemonResponse, RequestEnvelope, ResponseEnvelope } from "./protocol";

/**
 * Each request and answer on the daemon's socket, with and without the parts it may leave out. Whoever is at the other end may be
 * another version of jive, or skill-sync, so each must be written back exactly as it was read.
 */

const REQUESTS: ReadonlyArray<string> = [
  '{"_tag":"ProxyOrganizationWorkerFunction","organization":"jive-sh","kind":"query","path":"workers:budgets","argsJson":"{}"}',
  '{"_tag":"ProxyOrganizationWorkerHttp","organization":"jive-sh","method":"GET","pathAndQuery":"/worker/files?run=r1&ref=f1"}',
  '{"_tag":"ProxyOrganizationWorkerHttp","organization":"ozyman42","method":"POST","pathAndQuery":"/worker/feedback","contentType":"application/json","bodyBase64":"e30="}',
  '{"_tag":"AwaitOrganizationWorkerQuery","organization":"jive-sh","path":"workers:waiting","argsJson":"{}","waitSeconds":600}',
  '{"_tag":"AwaitOrganizationWorkerQuery","organization":"jive-sh","path":"workers:waiting","argsJson":"{}","skipJson":"[]","waitSeconds":600}',
  '{"_tag":"GetSession"}',
  '{"_tag":"WhoAmI"}',
  '{"_tag":"WhoAmI","includeOrganizations":true}',
  '{"_tag":"StartSignIn"}',
  '{"_tag":"AwaitSignIn"}',
  '{"_tag":"SignOut"}',
  '{"_tag":"SignOutAndConfirm"}',
  '{"_tag":"GetNpmConnectionReadiness"}',
  '{"_tag":"PostNpmCredential","credential":{"npmUser":"ada","token":"npm_x"}}',
  '{"_tag":"ListConnectable","system":"github"}',
  `{"_tag":"ConnectSystem","system":"github","oneTimeCode":{"code":"c","codeVerifier":"${"v".repeat(43)}","redirectUri":"http://127.0.0.1:5000/callback"}}`,
  '{"_tag":"AnswerSecurityKey","kind":"create","organization":"acme","challenge":"AAEC","rpId":"www.npmjs.com","origin":"https://www.npmjs.com","crossOrigin":false}',
  '{"_tag":"AnswerSecurityKey","kind":"get","organization":"acme","challenge":"AAEC","rpId":"www.npmjs.com","origin":"https://www.npmjs.com","crossOrigin":true,"allowCredentials":[]}',
  '{"_tag":"AnswerSecurityKey","kind":"get","organization":"acme","challenge":"AAEC","rpId":"www.npmjs.com","origin":"https://www.npmjs.com","crossOrigin":true,"allowCredentials":["AQID"]}',
  '{"_tag":"GetOrganizationSshPublicKey","organization":"acme"}',
  '{"_tag":"ResolveGitHostOrganization","owner":"Acme-Labs"}',
  '{"_tag":"Provision","kind":"convex-deployment","instance":{"name":"acme","note":null},"repositoryOwner":"acme","repositoryName":"site"}',
  '{"_tag":"Provision","kind":"convex-deployment","instance":null,"repositoryOwner":"acme","repositoryName":"site","environment":""}',
  '{"_tag":"CreateOrganization","name":"acme","convexServer":{"hosting":"managed"}}',
  '{"_tag":"CreateOrganization","name":"acme","convexServer":{"hosting":"selfHosted","url":"http://127.0.0.1:3210","adminKey":"k"}}',
  '{"_tag":"ChooseOrganizationRepository","name":"acme","repository":{"owner":"acme","name":"infra"}}',
  '{"_tag":"DescribeMachine"}',
  '{"_tag":"SignAsMachine","program":"skill-sync","message":"m"}',
  '{"_tag":"GetCompletions"}',
  '{"_tag":"GetCompletions","organization":"acme"}',
  '{"_tag":"ListCreatablePackages"}',
  '{"_tag":"GetCreatablePackage","name":"jive-abstract-library"}',
];

const RESPONSES: ReadonlyArray<string> = [
  '{"_tag":"Completions","snapshot":{"index":{"format":1,"packages":[]},"organizations":[]}}',
  '{"_tag":"ProxiedWorkerFunction","status":200,"bodyJson":"{}"}',
  '{"_tag":"ProxiedWorkerHttp","status":200,"bodyBase64":"e30="}',
  '{"_tag":"WorkerQueryAnswer","valueJson":"[]"}',
  '{"_tag":"WorkerQueryWaitEnded"}',
  '{"_tag":"ProxiedWorkerHttp","status":200,"contentType":"application/json","bodyBase64":"e30="}',
  '{"_tag":"SignedOut"}',
  '{"_tag":"SessionRemoved","sshKeyCacheCleared":true}',
  '{"_tag":"SignedIn","username":"ada","expiresAt":"2026-12-26T00:00:00.000Z","confirmedByServer":true,"organizations":["acme"]}',
  '{"_tag":"SignedIn","username":"ada","expiresAt":"2026-12-26T00:00:00.000Z","confirmedByServer":true,"organizations":["acme"],"organizationTeams":[{"organization":"acme","teams":["admin","engineering"]}]}',
  '{"_tag":"SignedIn","username":"ada","expiresAt":"2026-12-26T00:00:00.000Z","confirmedByServer":true,"organizations":["acme"],"organizationTeams":[{"organization":"acme","teams":["admin"]}],"organizationDomains":[{"organization":"acme","uuid":"11111111-2222-4333-8444-555555555555","domain":"11111111-2222-4333-8444-555555555555.org.jive.sh"}]}',
  '{"_tag":"SigningIn","loginUrl":"https://jive.sh/login","expiresAt":"2026-12-26T00:00:00.000Z"}',
  '{"_tag":"SigningIn","loginUrl":"https://jive.sh/login","expiresAt":"2026-12-26T00:00:00.000Z","approvalDevices":0}',
  '{"_tag":"SignedIn","username":"ada","expiresAt":"2026-12-26T00:00:00.000Z","confirmedByServer":true}',
  '{"_tag":"SignedIn","username":"ada","expiresAt":"2026-12-26T00:00:00.000Z","confirmedByServer":false,"unreachableServerUrl":"https://api.jive.sh"}',
  '{"_tag":"SignedIn","expiresAt":"2026-12-26T00:00:00.000Z","confirmedByServer":false,"unreachableServerUrl":"https://api.jive.sh"}',
  '{"_tag":"SignInFailed","reason":"r"}',
  '{"_tag":"SignInFinished"}',
  '{"_tag":"Ready"}',
  '{"_tag":"NotReady","reason":"r"}',
  '{"_tag":"Posted"}',
  '{"_tag":"Refused","reason":"r"}',
  '{"_tag":"ProvisionReady","instanceId":"i","outputs":{"url":"u"}}',
  '{"_tag":"ProvisionInProgress","retryAfterSeconds":3}',
  '{"_tag":"ProvisionPersonNeeded","reason":"r","url":"u"}',
  '{"_tag":"ProvisionPasskeyApproval","reason":"r","url":"u","rpId":"www.npmjs.com"}',
  '{"_tag":"ProvisionPasskeyApproval","reason":"r","url":"u","rpId":"www.npmjs.com","passkeyId":"p"}',
  '{"_tag":"ProvisionRefused","reason":"r"}',
  '{"_tag":"SystemConnected","account":"ada"}',
  '{"_tag":"SystemConnected","account":"ada","previousNotEnded":"r"}',
  '{"_tag":"SystemNotConnected","reason":"r"}',
  '{"_tag":"Connectables","organizations":["acme"]}',
  '{"_tag":"OrganizationCreated","url":"u"}',
  '{"_tag":"OrganizationRefused","reason":"r"}',
  '{"_tag":"OrganizationRepositorySelection","selection":{"status":"recorded","repository":{"owner":"acme","name":"infra"}}}',
  '{"_tag":"OrganizationRepositorySelection","selection":{"status":"recorded","repository":{"owner":"acme","name":"infra"},"remaining":["Database"]}}',
  '{"_tag":"OrganizationRepositorySelection","selection":{"status":"needsChoice","reason":"r"}}',
  '{"_tag":"OrganizationRepositorySelection","selection":{"status":"satisfied"}}',
  '{"_tag":"Failed","message":"m"}',
  '{"_tag":"SecurityKeyAnswer","credentialId":"AQ==","clientDataJSON":"e30=","authenticatorData":"AA==","signature":"AA=="}',
  '{"_tag":"SecurityKeyAnswer","credentialId":"AQ==","clientDataJSON":"e30=","authenticatorData":"AA==","attestationObject":"AA=="}',
  '{"_tag":"SecurityKeyRefused","reason":"r"}',
  '{"_tag":"GitHostOrganization","organization":"studio"}',
  '{"_tag":"OrganizationSshPublicKey","organization":"acme","publicKey":"ssh-ed25519 AAAA","publicKeyFile":"/f.pub"}',
  '{"_tag":"CreatablePackages","packages":[{"name":"jive-abstract-library","version":"1.0.0"}]}',
  '{"_tag":"CreatablePackage","package":{"name":"jive-abstract-library","version":"1.0.0","inputs":[],"hasCreateCode":true}}',
  '{"_tag":"CreatablePackage","package":{"name":"jive-abstract-library","version":"1.0.0","inputs":[],"hasCreateCode":true,"otherPublisher":"mallory"}}',
  '{"_tag":"NotCreatable","reason":"r"}',
  '{"_tag":"MachineDescribed","publicKey":"BA","keyStorage":"tpm","osName":"host"}',
  '{"_tag":"MachineSigned","signature":"AA"}',
];

const RequestLine = e.Schema.fromJsonString(RequestEnvelope);
const ResponseLine = e.Schema.fromJsonString(ResponseEnvelope);
const tagsOf = (lines: ReadonlyArray<string>) => new Set(lines.map((line) => line.slice('{"_tag":"'.length, line.indexOf('"', '{"_tag":"'.length))));

describe("written back as read", () => {
  test.each(REQUESTS.map((request) => ({ request })))("$request", ({ request }) => {
    const line = `{"protocolVersion":1,"requestId":"r1","request":${request}}`;
    expect(e.Schema.encodeSync(RequestLine)(e.Schema.decodeUnknownSync(RequestLine)(line))).toBe(line);
  });
  test.each(RESPONSES.map((response) => ({ response })))("$response", ({ response }) => {
    const line = `{"requestId":"r1","response":${response}}`;
    expect(e.Schema.encodeSync(ResponseLine)(e.Schema.decodeUnknownSync(ResponseLine)(line))).toBe(line);
  });
});

test("every request and every answer is above", () => {
  expect(tagsOf(REQUESTS).size).toBe(DaemonRequest.members.length);
  expect(tagsOf(RESPONSES).size).toBe(DaemonResponse.members.length);
});
