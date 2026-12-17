export function createRowIdentityRegistry() {
  const ids = new WeakMap<object, string>();
  let nextId = 1;

  function getRowId(item: object): string {
    let id = ids.get(item);
    if (id === undefined) {
      id = `r${nextId++}`;
      ids.set(item, id);
    }
    return id;
  }

  function preserveRowId<T extends object>(prev: object, next: T): T {
    ids.set(next, getRowId(prev));
    return next;
  }

  return { getRowId, preserveRowId };
}

export type RowIdentityRegistry = ReturnType<typeof createRowIdentityRegistry>;

// Schema paths use current indices. Draft paths follow object identity instead.
export type KvScopePath = string & { readonly __kvScopePath: unique symbol };

export function kvRoot(fieldKey: string): KvScopePath {
  return fieldKey as KvScopePath;
}

export function kvProperty(parent: KvScopePath, key: string): KvScopePath {
  return `${parent}.${key}` as KvScopePath;
}

export function kvRow(array: KvScopePath, rowId: string): KvScopePath {
  return `${array}.#${rowId}` as KvScopePath;
}
