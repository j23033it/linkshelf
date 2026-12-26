// Wrap a D1 database and count every round trip the way the Free plan does:
// each prepare().run/all/first/raw and each batch() call is one query.
export function countingDb(db: D1Database) {
  const state = { queries: 0, maxBinds: 0, rowsRead: 0 }, originals = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapper = {
      bind: (...values: unknown[]) => { state.maxBinds = Math.max(state.maxBinds, values.length); return wrap(statement.bind(...values)); },
      first: ((...args: unknown[]) => { state.queries++; return (statement.first as (...a: unknown[]) => unknown)(...args); }) as D1PreparedStatement['first'],
      run: ((...args: unknown[]) => { state.queries++; return (statement.run as (...a: unknown[]) => unknown)(...args); }) as D1PreparedStatement['run'],
      all: async () => {
        state.queries++;
        const result = await statement.all();
        state.rowsRead += result.meta.rows_read;
        return result;
      },
      raw: ((...args: unknown[]) => { state.queries++; return (statement.raw as (...a: unknown[]) => unknown)(...args); }) as D1PreparedStatement['raw'],
    } as unknown as D1PreparedStatement;
    originals.set(wrapper, statement);
    return wrapper;
  };
  const proxy = {
    prepare: (query: string) => wrap(db.prepare(query)),
    batch: (statements: D1PreparedStatement[]) => {
      state.queries++;
      return db.batch(statements.map(statement => originals.get(statement) ?? statement));
    },
    exec: (query: string) => db.exec(query),
    dump: () => db.dump(),
  } as unknown as D1Database;
  return { db: proxy, state };
}
