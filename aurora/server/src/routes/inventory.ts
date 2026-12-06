// Inventory: dental supplies and materials. Every stock change is kept in inventory_transactions.
// Admin and assistant manage items; a dentist can also take stock out (used in a procedure).
import { Router } from 'express';
import { asc, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { inventoryItems, inventoryReason, inventoryTransactions, users } from '../db/schema.ts';
import { auth, me, role } from '../middleware/auth.ts';
import { changeStock, warnLowStock } from '../stock.ts';
import { httpError, isDate, toId } from '../utils.ts';

const router = Router();

// The item fields from the request body, checked.
function itemFields(b: Record<string, unknown>) {
  const name = String(b.name ?? '').trim();
  if (!name) throw httpError(400, 'Name is required');
  if (name.length > 100) throw httpError(400, 'Name must be at most 100 characters');
  const reorder = Number(b.reorder_level ?? 10);
  if (!Number.isInteger(reorder) || reorder < 0) throw httpError(400, 'Reorder level must be a whole number, 0 or more');
  const expiry = b.expiry_date ? String(b.expiry_date) : null;
  if (expiry && !isDate(expiry)) throw httpError(400, 'Expiry date must look like 2027-06-30');
  return {
    name,
    category: String(b.category ?? '').trim().slice(0, 50) || 'Supplies',
    unit: String(b.unit ?? '').trim().slice(0, 20) || 'pcs',
    reorder_level: reorder,
    expiry_date: expiry,
  };
}

// GET /api/inventory -> every item
router.get('/', auth, role('admin', 'assistant', 'dentist'), async (req, res) => {
  res.json(await db.select().from(inventoryItems).orderBy(asc(inventoryItems.category), asc(inventoryItems.name)));
});

// GET /api/inventory/transactions?item_id= -> the stock history (newest 100)
router.get('/transactions', auth, role('admin', 'assistant', 'dentist'), async (req, res) => {
  const itemId = req.query.item_id ? toId(req.query.item_id, 'Inventory item') : null;
  const rows = await db
    .select({
      txn_id: inventoryTransactions.txn_id,
      item_id: inventoryTransactions.item_id,
      item_name: inventoryItems.name,
      unit: inventoryItems.unit,
      change: inventoryTransactions.change,
      quantity_after: inventoryTransactions.quantity_after,
      reason: inventoryTransactions.reason,
      note: inventoryTransactions.note,
      user_name: users.name,
      created_at: inventoryTransactions.created_at,
    })
    .from(inventoryTransactions)
    .innerJoin(inventoryItems, eq(inventoryItems.item_id, inventoryTransactions.item_id))
    .leftJoin(users, eq(users.user_id, inventoryTransactions.user_id))
    .where(itemId ? eq(inventoryTransactions.item_id, itemId) : undefined)
    .orderBy(desc(inventoryTransactions.created_at), desc(inventoryTransactions.txn_id))
    .limit(100);
  res.json(rows);
});

// POST /api/inventory -> register an item. body: item fields + quantity (the starting stock)
router.post('/', auth, role('admin', 'assistant'), async (req, res) => {
  const fields = itemFields(req.body);
  const quantity = Number(req.body.quantity ?? 0);
  if (!Number.isInteger(quantity) || quantity < 0) throw httpError(400, 'Quantity must be a whole number, 0 or more');
  const id = await db.transaction(async (tx) => {
    const [item] = await tx.insert(inventoryItems).values(fields).returning({ item_id: inventoryItems.item_id });
    if (quantity > 0) await changeStock(tx, { itemId: item.item_id, change: quantity, reason: 'Stock In', userId: me(req).user_id, note: 'Starting stock' });
    return item.item_id;
  });
  res.status(201).json({ item_id: id, message: 'Item added' });
});

// PUT /api/inventory/:id -> edit the item details (not the quantity: use /adjust for that)
router.put('/:id', auth, role('admin', 'assistant'), async (req, res) => {
  const id = toId(req.params.id, 'Inventory item');
  const [row] = await db.update(inventoryItems).set(itemFields(req.body)).where(eq(inventoryItems.item_id, id)).returning({ item_id: inventoryItems.item_id });
  if (!row) throw httpError(404, 'Inventory item not found');
  res.json({ message: 'Item updated' });
});

// POST /api/inventory/:id/adjust -> change the stock. body: { change: +10 | -2, reason, note? }
// A dentist may only take stock out as "Used".
router.post('/:id/adjust', auth, role('admin', 'assistant', 'dentist'), async (req, res) => {
  const id = toId(req.params.id, 'Inventory item');
  const change = Number(req.body.change);
  if (!Number.isInteger(change) || change === 0) throw httpError(400, 'Change must be a whole number other than 0');
  const reason = req.body.reason;
  if (!inventoryReason.enumValues.includes(reason)) throw httpError(400, `Reason must be one of: ${inventoryReason.enumValues.join(', ')}`);
  if (reason === 'Stock In' && change < 0) throw httpError(400, 'Stock In must add stock');
  if ((reason === 'Used' || reason === 'Expired') && change > 0) throw httpError(400, `${reason} must take stock out`);
  if (me(req).role === 'dentist' && reason !== 'Used') throw httpError(403, 'Dentists can only record stock used');
  const note = String(req.body.note ?? '').trim().slice(0, 255) || null;

  const low = await db.transaction((tx) => changeStock(tx, { itemId: id, change, reason, userId: me(req).user_id, note }));
  await warnLowStock([low]);
  res.json({ message: 'Stock updated' });
});

// DELETE /api/inventory/:id (admin) -> remove an item and its history
router.delete('/:id', auth, role('admin'), async (req, res) => {
  const id = toId(req.params.id, 'Inventory item');
  const [row] = await db.delete(inventoryItems).where(eq(inventoryItems.item_id, id)).returning({ item_id: inventoryItems.item_id });
  if (!row) throw httpError(404, 'Inventory item not found');
  res.json({ message: 'Item removed' });
});

export default router;
