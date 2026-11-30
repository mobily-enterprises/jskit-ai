/**
 * The attributes Vue gives a component's root element for scoped styles: the scope of the template that renders the
 * component and the slot scopes it renders in, then the same for each component above whose root it is. A component
 * that gives its attributes to an element other than its root (`inheritAttrs: false`) binds these on that element too,
 * so a class it is given meets the scoped rules of the template that gave it, as it would on the root; Vue alone gives
 * them only to the root. Vue's server renderer walks the same chain for the root (renderComponentSubTree).
 * @param {import("vue").ComponentInternalInstance} instance The component's own, from getCurrentInstance() in setup.
 * @returns {Record<string, "">}
 */
function rootScopeAttributes(instance) {
  /** @type {Record<string, "">} */
  const attributes = {};
  let current = instance;
  while (current) {
    const { vnode, parent } = current;
    for (const scopeId of [vnode.scopeId, ...(vnode.slotScopeIds ?? [])]) {
      if (scopeId) {
        attributes[scopeId] = "";
      }
    }
    current = parent && parent.subTree === vnode ? parent : null;
  }
  return attributes;
}

export { rootScopeAttributes };
