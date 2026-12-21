/** How many items there are per package manager. Managers without any are not listed. */
export type ManagerCounts = Record<string, number>;

// Only own keys count: a custom package manager can be named like something every
// object inherits, such as "constructor".
export function getManagerCount(counts: Readonly<ManagerCounts> | undefined, manager: string): number {
  return counts && Object.hasOwn(counts, manager) ? counts[manager] : 0;
}

export function addToManagerCount(counts: ManagerCounts, manager: string, amount = 1): void {
  counts[manager] = getManagerCount(counts, manager) + amount;
}
