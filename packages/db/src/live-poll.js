//@ts-check
/**
 * The live poll (LIVE-FORMAT §6): opt-in with `openStore({ live: { pollMs } })`
 * on a store whose engine keeps a commit counter. It runs only while an
 * incremental or rerun live query is open: every `pollMs` it reads the
 * counter, and where another connection moved it, reads every maintained
 * live query again. With no such query open there is no timer and no
 * read, and the timer never keeps a process alive.
 */
import { chain } from './driver.js';

/**
 * @param {number} everyMs - the period
 * @param {() => any} probe - the counter, read where the caller is
 * @param {(seen: any) => any} check - one tick's work under the store
 *   gate: read the counter, read the queries again if it is not `seen`,
 *   and answer the counter read
 */
export function createLivePoll(everyMs, probe, check) {
  /** @type {any} */
  let timer;
  /** @type {any} the counter the open queries' reads have seen */
  let seen;
  let active = false;
  let ticking = false;
  const schedule = () => {
    timer = setTimeout(tick, everyMs);
    timer.unref?.();
  };
  const tick = () => {
    timer = undefined;
    ticking = true;
    // a tick the gate refuses (a strict store's open transaction, a store
    // closing) keeps the counter it had, so the next one reads again
    Promise.resolve().then(() => check(seen)).then((current) => { seen = current; }, () => {})
      .then(() => {
        ticking = false;
        if (active) schedule();
      });
  };
  return {
    /** Before a registration while nothing is open: the counter its
     * first read sees, or a later one. */
    prime: () => (active ? undefined : chain(probe(), (current) => { seen = current; })),
    /** @param {number} open - the open maintained registrations */
    watch(open) {
      if (open > 0 && !active) {
        active = true;
        if (!ticking) schedule();
      }
      else if (open === 0 && active) {
        active = false;
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
