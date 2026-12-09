/** Kind of stored object: `blob`, `tree` or `commit`. */
export type ObjectType = 'blob' | 'tree' | 'commit';

/** Raw file content. */
export interface BlobObject {
  type: 'blob';
  data: Buffer;
}

/** A named entry of a tree, pointing at a blob or another tree by hash. */
export interface TreeEntry {
  name: string;
  hash: string;
  type: ObjectType;
}

/** A directory listing. */
export interface TreeObject {
  type: 'tree';
  entries: TreeEntry[];
}

/** A snapshot: the tree hash, parent commits, author, message and optional telemetry. */
export interface CommitObject {
  type: 'commit';
  treeHash: string;
  parents: string[];
  author: string;
  message: string;
  telemetry: Record<string, unknown>;
}

/** Any object the store can hold. */
export type CasObject = BlobObject | TreeObject | CommitObject;

/** One entry that differs between two trees, with its old and new hash. */
export interface DiffEntry {
  name: string;
  status: 'added' | 'removed' | 'modified';
  oldHash?: string;
  newHash?: string;
}

/** Entries added, removed and modified between two trees. */
export interface DiffResult {
  added: DiffEntry[];
  removed: DiffEntry[];
  modified: DiffEntry[];
}
