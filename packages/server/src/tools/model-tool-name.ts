/**
 * Name under which a catalog tool is offered to a model.
 *
 * Catalog names are namespaced with dots (`json.parse`, `knowledge.read`),
 * but model providers and the Strands registry accept only letters,
 * digits, `_` and `-`. Manifests, allowlists, authorization and the tool
 * journal keep the catalog name; only the model sees this one.
 */
export function modelToolName(catalogName: string): string {
  return catalogName.replace(/[^A-Za-z0-9_-]/g, '_');
}
