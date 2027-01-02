import type { IJiveServer } from "@/modules/jive-server/interface";
import type { ISession } from "@/modules/session/interface";
import { gitAuthorReader } from "./author-reader";
import { checkoutTreeReader } from "./checkout-tree-reader";
import type { IGitSetupReader } from "./interface";
import { repositoryReadReader } from "./repository-read-reader";

interface Dependencies {
  readonly jiveServer: Pick<IJiveServer, "resolveGitAuthor" | "resolveRepositoryReadConnection" | "readRepositorySubmodules">;
  readonly session: Pick<ISession, "currentUser">;
}

export function gitSetupReader(dependencies: Dependencies): IGitSetupReader {
  return {
    ...gitAuthorReader(dependencies),
    ...repositoryReadReader(dependencies),
    ...checkoutTreeReader(dependencies),
  };
}
