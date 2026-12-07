/** A reader of an engine's application triggers back into the declared
 * database rules they are exactly equal to, and of a store-owned table's own
 * rule programs back into the rules that plan them (MODEL-FORMAT §13.6): pass
 * it as introspection's `triggers` option. `programs` reads the program rows
 * an engine's catalog keeps apart from its triggers (PostgreSQL's), which
 * introspection reads before it asks `read`. */
export interface TriggerRuleReader {
  read(dialect: unknown, schema: unknown, joinTables: ReadonlySet<string>): unknown;
  programs?(connection: unknown, namespace: string | undefined): unknown;
}

/** The trigger reader: `store.introspect({ triggers: sqliteTriggers })`. It
 * reads SQLite application triggers, and a store-owned table's rule programs
 * on SQLite and PostgreSQL. */
export declare const sqliteTriggers: TriggerRuleReader;
