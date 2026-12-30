// The numbers under which sessions of other machines are listed here. Each machine numbers its own peers
// (`slot` in its config), so a number is local to one room. All of them stay below 2^31.

export const FIRST_STAND_IN = 1_000_000_000;
export const SPAN = 10_000_000; // pids per slot
export const MAX_SLOT = 99;

/** The stand-in for process `pid` of the peer in `slot`. Slot 0 and pid 0 are for the watchers. */
export const standIn = (slot, pid) => FIRST_STAND_IN + slot * SPAN + pid;

/** The slot of a stand-in number, or undefined for a real pid and for a number no slot covers. */
export function slotOf(id) {
  if (!Number.isInteger(id) || id < FIRST_STAND_IN) return undefined;
  const slot = Math.floor((id - FIRST_STAND_IN) / SPAN);
  return slot <= MAX_SLOT ? slot : undefined;
}
