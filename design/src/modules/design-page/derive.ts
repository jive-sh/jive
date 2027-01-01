import { Array as Arrays, Effect, Equal, Option, pipe } from "effect";
import type { DesignData, PackageNote } from "../design-data/interface";
import type { PackageFolder } from "../package-folders/interface";
import { AmbiguousExtends, ExtendsCycle, PackageStatus, type DesignPage, type PackageRow, type PackageToDeleteRow } from "./model";

interface DesignInputs {
  readonly data: DesignData;
  readonly folders: ReadonlyArray<PackageFolder>;
}

export interface DerivedDesignPage {
  /** Everything but the CLI section, which comes from the CLI, not the packages. */
  readonly page: Omit<DesignPage, "cli">;
  /** Design data entries that no longer match the packages, each with what to change. */
  readonly staleNotes: ReadonlyArray<string>;
}

interface PackageNode {
  readonly name: string;
  readonly group: string;
  readonly status: PackageStatus;
  /** The row this one is indented under, when that row is in the same group. */
  readonly maybeParentCandidate: Option.Option<string>;
}

const noteFor = (data: DesignData, name: string): Option.Option<PackageNote> => Arrays.findFirst(data.packages, (note) => note.name === name);

const groupFor = (data: DesignData, name: string): string =>
  pipe(
    noteFor(data, name),
    Option.flatMap((note) => note.group),
    Option.orElse(() =>
      Option.map(
        Arrays.findFirst(data.groups, (group) => name.startsWith(group.namePrefix)),
        ({ label }) => label,
      ),
    ),
    Option.getOrElse(() => data.groupForOtherPackages.label),
  );

/**
 * A folder is on the page when the design data lists it, a group's name prefix claims it, or it is built with
 * Jive (a jive block, or a dependency on a jive-abstract-* package).
 */
const isShown = (data: DesignData, folder: PackageFolder): boolean =>
  Option.isSome(noteFor(data, folder.name)) ||
  data.groups.some((group) => folder.name.startsWith(group.namePrefix)) ||
  (folder.contents._tag === "Manifest" && (folder.contents.hasJiveBlock || folder.contents.abstractDependencies.length > 0));

const generatedClientsOf = (folders: ReadonlyArray<PackageFolder>) =>
  folders.flatMap((folder) =>
    folder.contents._tag === "Manifest" && Option.isSome(folder.contents.maybeGeneratedClientName)
      ? [{ backend: folder.name, client: folder.contents.maybeGeneratedClientName.value }]
      : [],
  );

/** Every package name whose npm version the page shows. */
export const packagesToLookUp = ({ data, folders }: DesignInputs): ReadonlyArray<string> => {
  const shown = folders.filter((folder) => isShown(data, folder));
  return [...shown.map((folder) => folder.name), ...generatedClientsOf(shown).map(({ client }) => client), ...data.packagesToDelete.map((entry) => entry.name)];
};

function* extendedAbstract(folder: PackageFolder, folderByName: ReadonlyMap<string, PackageFolder>): Effect.fn.Return<Option.Option<string>, AmbiguousExtends> {
  const { contents } = folder;
  if (contents._tag !== "Manifest") return Option.none();
  const direct = contents.abstractDependencies;
  const called = [folder.name, ...direct].filter((name) => {
    const maybeProvider = Option.fromUndefinedOr(folderByName.get(name));
    return Option.exists(maybeProvider, ({ contents: provider }) => {
      return provider._tag === "Manifest" && provider.abstractCommands.some((command) => contents.cicdCommands.has(command));
    });
  });
  if (called.length > 1) return yield* new AmbiguousExtends({ packageName: folder.name, candidates: called });
  // A self-hosted abstract has no parent. Its build dependencies can depend on it in turn.
  if (called.length === 1) return Option.filter(Arrays.head(called), (name) => name !== folder.name);

  const abstractsOf = (name: string): ReadonlyArray<string> =>
    Option.match(Option.fromNullishOr(folderByName.get(name)), {
      onNone: () => [],
      onSome: ({ contents }) => (contents._tag === "Manifest" ? contents.abstractDependencies : []),
    });
  const ancestorsOf = (name: string, seen: Set<string> = new Set()): Set<string> => {
    for (const parent of abstractsOf(name)) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      ancestorsOf(parent, seen);
    }
    return seen;
  };
  // Without a matching hook, keep the most specific dependency.
  const candidates = direct.filter((abstract) => !direct.some((other) => other !== abstract && ancestorsOf(other).has(abstract)));
  if (candidates.length > 1) return yield* new AmbiguousExtends({ packageName: folder.name, candidates });
  return Arrays.head(candidates);
}

const folderStatus = (folder: PackageFolder, maybeNote: Option.Option<PackageNote>, maybePublishedVersion: Option.Option<string>): PackageStatus => {
  const maybeBuilding = Option.flatMap(maybeNote, (note) => note.building);
  if (Option.isSome(maybeBuilding)) return PackageStatus.Building({ maybePublishedVersion, next: maybeBuilding.value });
  if (Option.isSome(maybePublishedVersion)) return PackageStatus.Published({ version: maybePublishedVersion.value });
  switch (folder.contents._tag) {
    case "Manifest":
      return PackageStatus.Built();
    case "Empty":
      return PackageStatus.Empty();
    case "DocsOnly":
      return PackageStatus.DocsOnly();
    case "Stub":
      return PackageStatus.Stub();
  }
};

/**
 * A package sits under its abstract when both are in the same group. A backend's published client sits
 * under the backend. Rows keep the design data's order, followed by unlisted packages by name.
 */
export function* deriveDesignPage(
  inputs: DesignInputs & { readonly publishedVersionOf: (packageName: string) => Option.Option<string> },
): Effect.fn.Return<DerivedDesignPage, AmbiguousExtends | ExtendsCycle> {
  const { data, folders, publishedVersionOf } = inputs;
  const folderByName = new Map(folders.map((folder) => [folder.name, folder]));
  const shown = folders.filter((folder) => isShown(data, folder));
  const nodes: Array<PackageNode> = [];
  const staleNotes: Array<string> = [];

  for (const folder of shown) {
    nodes.push({
      name: folder.name,
      group: groupFor(data, folder.name),
      status: folderStatus(folder, noteFor(data, folder.name), publishedVersionOf(folder.name)),
      maybeParentCandidate: yield* extendedAbstract(folder, folderByName),
    });
  }
  for (const { backend, client } of generatedClientsOf(shown)) {
    if (folderByName.has(client)) continue;
    nodes.push({
      name: client,
      group: groupFor(data, backend),
      status: Option.match(publishedVersionOf(client), {
        onSome: (version) => PackageStatus.Published({ version }),
        onNone: () => PackageStatus.Built(),
      }),
      maybeParentCandidate: Option.some(backend),
    });
  }
  const nodeNames = new Set(nodes.map((node) => node.name));
  for (const note of data.packages) {
    const exists = nodeNames.has(note.name);
    if (Option.isSome(note.proposed)) {
      if (exists) {
        staleNotes.push(`${note.name} has a package folder now: delete "proposed" from its entry`);
        continue;
      }
      if (Option.isSome(note.building)) {
        staleNotes.push(`${note.name} is proposed, so its "building" note is not shown`);
      }
      nodes.push({
        name: note.name,
        group: groupFor(data, note.name),
        status: PackageStatus.Proposed(),
        maybeParentCandidate: note.proposed.value.extends,
      });
    } else if (!exists) {
      staleNotes.push(`${note.name} has no package folder: delete its entry or mark it proposed`);
    }
  }

  /** Where the design data lists a package; after every listed one when it doesn't. */
  const listedPosition = ({ name }: PackageNode): number =>
    Option.getOrElse(
      Arrays.findFirstIndex(data.packages, (note) => note.name === name),
      () => data.packages.length,
    );
  const displayOrder = (left: PackageNode, right: PackageNode) => listedPosition(left) - listedPosition(right) || left.name.localeCompare(right.name);
  const groupByName = new Map(nodes.map((node) => [node.name, node.group]));
  const parentOf = (node: PackageNode): Option.Option<string> =>
    Option.filter(node.maybeParentCandidate, (parent) => Option.contains(Option.fromNullishOr(groupByName.get(parent)), node.group));
  const rowsUnder = (group: string, maybeParent: Option.Option<string>): ReadonlyArray<PackageRow> =>
    nodes
      .filter((node) => node.group === group && Equal.equals(parentOf(node), maybeParent))
      .toSorted(displayOrder)
      .map((node) => ({
        name: node.name,
        status: node.status,
        maybePurpose: Option.flatMap(noteFor(data, node.name), (note) => note.purpose),
        children: rowsUnder(group, Option.some(node.name)),
      }));

  const groups = [...data.groups, data.groupForOtherPackages].map((group) => ({
    label: group.label,
    maybeDescription: group.description,
    rows: rowsUnder(group.label, Option.none()),
  }));
  const rendered = new Set<string>();
  const collect = (rows: ReadonlyArray<PackageRow>): void =>
    rows.forEach((row) => {
      rendered.add(row.name);
      collect(row.children);
    });
  groups.forEach((group) => collect(group.rows));
  const unreachable = nodes.filter((node) => !rendered.has(node.name)).map((node) => node.name);
  if (unreachable.length > 0) return yield* new ExtendsCycle({ packageNames: unreachable });

  const packagesToDelete: Array<PackageToDeleteRow> = [];
  for (const entry of data.packagesToDelete) {
    const maybePublishedVersion = publishedVersionOf(entry.name);
    const maybeFolderPath = Option.map(Option.fromNullishOr(folderByName.get(entry.name)), (folder) => folder.path);
    if (Option.isNone(maybePublishedVersion) && Option.isNone(maybeFolderPath)) {
      staleNotes.push(`${entry.name} is gone from npm and packages/: delete its packagesToDelete entry`);
      continue;
    }
    packagesToDelete.push({ name: entry.name, reason: entry.reason, maybePublishedVersion, maybeFolderPath });
  }

  return { page: { openDecisions: data.openDecisions, packagesToDelete, groups }, staleNotes };
}
