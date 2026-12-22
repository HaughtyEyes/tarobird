import { openDB, type DBSchema, type IDBPDatabase } from "idb";

/** What this phone keeps about one permission it gave a Host through the
 * TaroBird push service. The APNs token itself is never stored. */
export type OfficialGrant = {
  grant: string;
  hostId: string;
  /** Withdraws this grant at the push service without the Host. Phone only. */
  revoke: string;
  /** `confirming`: saved before the Host can hold a ticket for it.
   * `live`: the Host confirmed it. `revoking`: waiting to be withdrawn. */
  phase: "confirming" | "live" | "revoking";
  /** SHA-256 of the token that was verified, to notice a replaced token. */
  tokenHash: string;
  /** The service forgets the grant after this, so nothing is left to withdraw. */
  until: number;
  liveAt: number;
  /** Replaces a permission that is still in use. While its outcome is unknown
   * the Host may hold either ticket, so neither is withdrawn. */
  renewal?: boolean;
  /** The verified token was replaced and could not be verified again yet. */
  stale?: boolean;
  /** Failed automatic verifications (live) or withdrawals (revoking). */
  tries: number;
  nextAt: number;
};

interface OfficialPushDb extends DBSchema {
  grants: { key: string; value: OfficialGrant; indexes: { host: string } };
}

// Its own database: pending withdrawals must outlive the Host's cache, which a
// Host removal deletes, and the pairing data, which a local reset clears.
let database: Promise<IDBPDatabase<OfficialPushDb>> | undefined;
function open(): Promise<IDBPDatabase<OfficialPushDb>> {
  database ??= openDB<OfficialPushDb>("tarobird-official-push", 1, {
    upgrade(db) { db.createObjectStore("grants", { keyPath: "grant" }).createIndex("host", "hostId"); },
    terminated() { database = undefined; },
  }).catch(error => { database = undefined; throw error; });
  return database;
}

export async function saveGrant(value: OfficialGrant): Promise<void> {
  const tx = (await open()).transaction("grants", "readwrite", { durability: "strict" });
  await tx.store.put(value); await tx.done;
}
/** Changes a grant only while it still is what the caller saw. A grant that is
 * being withdrawn never becomes usable again. */
export async function updateGrant(grant: string, phase: OfficialGrant["phase"], change: Partial<OfficialGrant>): Promise<boolean> {
  const tx = (await open()).transaction("grants", "readwrite", { durability: "strict" });
  const current = await tx.store.get(grant), matches = current?.phase === phase;
  if (matches) await tx.store.put({ ...current, ...change });
  await tx.done; return matches;
}
export async function forgetGrant(grant: string): Promise<void> { await (await open()).delete("grants", grant); }
export async function liveGrant(hostId: string): Promise<OfficialGrant | undefined> {
  const all = await (await open()).getAllFromIndex("grants", "host", hostId);
  return all.filter(item => item.phase === "live").sort((a, b) => b.liveAt - a.liveAt)[0];
}
export async function allGrants(): Promise<OfficialGrant[]> { return (await open()).getAll("grants"); }
/** Marks grants for withdrawal and returns how many changed. */
export async function retireGrants(select: (item: OfficialGrant) => boolean): Promise<number> {
  const tx = (await open()).transaction("grants", "readwrite", { durability: "strict" });
  let changed = 0;
  for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
    if (cursor.value.phase === "revoking" || !select(cursor.value)) continue;
    await cursor.update({ ...cursor.value, phase: "revoking", tries: 0, nextAt: 0 }); changed++;
  }
  await tx.done; return changed;
}
