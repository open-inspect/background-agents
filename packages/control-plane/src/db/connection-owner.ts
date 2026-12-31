/** Who a model provider connection belongs to: a user's ID, or null for the workspace. */
export type ConnectionOwner = string | null;

/** The owners whose connections an operation covers; "all" is the workspace and every user. */
export type ConnectionOwners = readonly ConnectionOwner[] | "all";

export const WORKSPACE_OWNERS: ConnectionOwners = [null];

/** The connections work done for `userId` may use: the workspace's, plus that user's own. */
export function usableOwners(userId: ConnectionOwner): ConnectionOwner[] {
  return userId ? [userId, null] : [null];
}

/** A predicate on an owner column, and the values bound to its placeholders. */
export function ownerCondition(
  column: string,
  owners: ConnectionOwners
): { sql: string; params: ConnectionOwner[] } {
  if (owners === "all") return { sql: "1 = 1", params: [] };
  return {
    sql: `(${owners.map(() => `${column} IS ?`).join(" OR ")})`,
    params: [...owners],
  };
}
