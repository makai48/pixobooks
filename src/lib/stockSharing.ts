import type { Item, StockSharingDirection, StockSharingMapping } from "@/types";

/**
 * UI/read-model availability only. The database writer remains authoritative:
 * this helper never changes stock and deliberately follows one mapping hop.
 * It makes BOM/POS availability reflect an approved pack/sheet relationship
 * without inventing a recursive substitution graph in the browser.
 */
export function availableStockWithSharing(
  itemId: string,
  items: Item[],
  mappings: StockSharingMapping[] = [],
): number {
  const item = items.find((candidate) => candidate.id === itemId);
  if (!item) return 0;
  let available = Math.max(0, Number(item.stock) || 0);

  for (const mapping of mappings) {
    if (!mapping.active) continue;
    if (
      mapping.destinationItemId === itemId &&
      (mapping.direction === "source_to_destination" ||
        mapping.direction === "bidirectional")
    ) {
      const source = items.find((candidate) => candidate.id === mapping.sourceItemId);
      available += Math.max(0, Number(source?.stock) || 0) * mapping.ratio;
    } else if (
      mapping.sourceItemId === itemId &&
      (mapping.direction === "destination_to_source" ||
        mapping.direction === "bidirectional")
    ) {
      const destination = items.find(
        (candidate) => candidate.id === mapping.destinationItemId,
      );
      available +=
        Math.max(0, Number(destination?.stock) || 0) / mapping.ratio;
    }
  }
  return available;
}

export function stockSharingDirectionLabel(
  direction: StockSharingDirection,
): string {
  if (direction === "bidirectional") return "Both directions";
  return direction === "source_to_destination"
    ? "Source to destination"
    : "Destination to source";
}
