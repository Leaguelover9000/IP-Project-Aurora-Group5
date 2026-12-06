// Changes an inventory item's quantity and writes the change to the history (inventory_transactions).
// Used by the inventory page and when a dentist records the materials used in a visit.
import { eq, sql } from 'drizzle-orm';
import { db } from './db/index.ts';
import { inventoryItems, inventoryTransactions } from './db/schema.ts';
import { notifyRole } from './notify.ts';
import { httpError } from './utils.ts';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function changeStock(
  tx: Tx,
  opts: {
    itemId: number;
    change: number;
    reason: 'Stock In' | 'Used' | 'Adjustment' | 'Expired';
    userId: number;
    note?: string | null;
    recordId?: number | null;
  },
) {
  // lock the row so two changes at the same time cannot lose one another
  const [item] = await tx.select().from(inventoryItems).where(eq(inventoryItems.item_id, opts.itemId)).for('update');
  if (!item) throw httpError(404, 'Inventory item not found');
  const after = item.quantity + opts.change;
  if (after < 0) throw httpError(409, `Not enough ${item.name} in stock (only ${item.quantity} ${item.unit} left)`);

  await tx.update(inventoryItems).set({ quantity: sql`${inventoryItems.quantity} + ${opts.change}` }).where(eq(inventoryItems.item_id, item.item_id));
  await tx.insert(inventoryTransactions).values({
    item_id: item.item_id,
    change: opts.change,
    quantity_after: after,
    reason: opts.reason,
    note: opts.note ?? null,
    user_id: opts.userId,
    record_id: opts.recordId ?? null,
  });
  // tell the admins the moment an item drops to its reorder level
  return item.quantity > item.reorder_level && after <= item.reorder_level
    ? { name: item.name, quantity: after, unit: item.unit }
    : null;
}

// Call after the transaction is saved, with what changeStock returned.
export async function warnLowStock(low: ({ name: string; quantity: number; unit: string } | null)[]) {
  for (const item of low) {
    if (item) {
      await notifyRole(
        ['admin'],
        `Low stock: ${item.name} is down to ${item.quantity} ${item.unit}. Please restock.`,
        '/inventory',
        { kind: 'low-stock' },
      );
    }
  }
}
