//@ts-check
/** The text of a database rule's installed programs, as each release planned
 * it. A store holds no mark of the release that installed its programs, so an
 * installed program is recognized only as the exact text one of these
 * spellings plans for the model: the latest, which this release plans and
 * creates, or an earlier one, which a store a previous release created holds
 * until a reviewed link replaces it (`planProgramUpgrade`). A text no spelling
 * plans is drift. Each entry names the features that tell its text from the
 * one before; only these combinations were ever installed, so no other is
 * recognized, and a spelling stays until a major release retires it. */

/**
 * @typedef {object} ProgramSpelling
 * @property {boolean} lockedProbe - on PostgreSQL an `$exists-row` probe that
 *   no odd number of `$not`s encloses locks the row it finds, `FOR KEY SHARE`
 *   or `FOR SHARE` as the store's probe does (MODEL-FORMAT §13.2); SQLite
 *   spells no lock, so its text is the same
 * @property {boolean} unlockedRecheck - on PostgreSQL a check whose probe
 *   locks the row it finds asks again, where the check refuses the write,
 *   whether the rule passes with every such probe read unlocked; where it does,
 *   the program raises the unlockable-row refusal (`UNLOCKABLE_MARKER`, the
 *   store's `JD2099`) naming the first probed entity whose row only the
 *   unlocked read finds, as the store's own probe does (MODEL-FORMAT §13.3),
 *   and refuses in the rule's name otherwise; a check that locks no row, and
 *   every SQLite program, which spells no lock, keeps its text
 * @property {boolean} prefixedProbe - on PostgreSQL an `$exists-row` probe
 *   keyed by a string no schema bounds compares its leading characters as
 *   well, which are what an index over it keys (`textPrefix`), and so does
 *   each string that keys a probe of the same table's rules; SQLite's indexes
 *   key the string whole, so its text is the same
 */

/** @type {readonly Readonly<ProgramSpelling>[]} */
export const PROGRAM_SPELLINGS = Object.freeze([
  // every release before the probe's lock
  Object.freeze({ lockedProbe: false, unlockedRecheck: false, prefixedProbe: false }),
  // the releases whose locked probe refused in the rule's name a row it could read but not lock
  Object.freeze({ lockedProbe: true, unlockedRecheck: false, prefixedProbe: false }),
  // the releases whose indexes keyed a string of any length whole
  Object.freeze({ lockedProbe: true, unlockedRecheck: true, prefixedProbe: false }),
  // this release
  Object.freeze({ lockedProbe: true, unlockedRecheck: true, prefixedProbe: true }),
]);

/** The spelling this release plans: the last. */
export const CURRENT_SPELLING = PROGRAM_SPELLINGS.length - 1;
