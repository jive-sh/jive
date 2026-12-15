import type { EffectGen } from "effective-modules";
import type { ConnectorMounts } from "@/modules/organizations/connector-list";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "./interface";

export interface IConnectorClient {
  listConnectors(name: string): EffectGen<ConnectorMounts, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
}
