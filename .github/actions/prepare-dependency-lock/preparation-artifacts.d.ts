export interface PublishedPackage {
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly jive: unknown;
  readonly exports: unknown;
}

export type SourceFiles = Readonly<Record<string, string>>;

export declare function preparationSourceFiles(name: string): ReadonlyArray<string>;
export declare function preparationArtifacts(
  source: SourceFiles,
  published: PublishedPackage,
): { readonly manifest: string; readonly config: SourceFiles };
