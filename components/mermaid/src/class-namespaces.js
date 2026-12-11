//@ts-check
/**
 * @file A class diagram's namespaces, as its layout and its printer read
 * them from the tree: a class or a note names the namespace it stands in by
 * its whole path (`App.Model`), and a namespace inside another is named in
 * it (`App.Model` is in `App`), so a path stands for each one above it too.
 */

/**
 * The path around a namespace's, or null at the top.
 * @param {string} id @returns {string | null}
 */
export function namespaceAround(id) {
  const at = id.lastIndexOf('.');
  return at === -1 ? null : id.slice(0, at);
}

/**
 * Every namespace of a class tree, by its path, one around others before
 * them, and the label each is drawn by: its own, or its path's last name.
 * @param {any} ast @returns {Map<string, string>}
 */
export function classNamespaces(ast) {
  /** @type {Map<string, string>} */
  const spaces = new Map();
  const add = (/** @type {string} */ id) => {
    for (let at = id.indexOf('.'); ; at = id.indexOf('.', at + 1)) {
      const path = at === -1 ? id : id.slice(0, at);
      if (!spaces.has(path)) spaces.set(path, path.slice(path.lastIndexOf('.') + 1));
      if (at === -1) return;
    }
  };
  for (const { id, label } of ast.namespaces ?? []) {
    add(id);
    if (label != null) spaces.set(id, label);
  }
  for (const { namespace } of [...ast.classes, ...(ast.notes ?? [])]) if (namespace != null) add(namespace);
  return spaces;
}
