// The logged-in user's notifications (the bell in the menu).
import { Router } from 'express';
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { notifications } from '../db/schema.ts';
import { auth, me } from '../middleware/auth.ts';
import { toId } from '../utils.ts';

const router = Router();

// GET /api/notifications -> { unread, items } (the newest 30)
router.get('/', auth, async (req, res) => {
  const mine = eq(notifications.user_id, me(req).user_id);
  const items = await db.select().from(notifications).where(mine).orderBy(desc(notifications.created_at)).limit(30);
  const [{ n }] = await db.select({ n: count() }).from(notifications).where(and(mine, isNull(notifications.read_at)));
  res.json({ unread: n, items });
});

// PATCH /api/notifications/read-all
router.patch('/read-all', auth, async (req, res) => {
  await db
    .update(notifications)
    .set({ read_at: sql`now()` })
    .where(and(eq(notifications.user_id, me(req).user_id), isNull(notifications.read_at)));
  res.json({ message: 'All marked as read' });
});

// PATCH /api/notifications/:id/read
router.patch('/:id/read', auth, async (req, res) => {
  const id = toId(req.params.id, 'Notification');
  await db
    .update(notifications)
    .set({ read_at: sql`now()` })
    .where(and(eq(notifications.notification_id, id), eq(notifications.user_id, me(req).user_id)));
  res.json({ message: 'Marked as read' });
});

export default router;
