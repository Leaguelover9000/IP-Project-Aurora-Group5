// User accounts (admin only): staff accounts, roles and switching accounts on or off.
// Dentist accounts are made on the Dentists page, because they also need a dentist profile.
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { asc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { users, type Role } from '../db/schema.ts';
import { auth, me, role } from '../middleware/auth.ts';
import { httpError, isEmail, toId } from '../utils.ts';

const router = Router();

// the roles that can be given here (not dentist, see above)
const ROLES: Role[] = ['admin', 'receptionist', 'assistant', 'patient'];

// GET /api/users -> every account
router.get('/', auth, role('admin'), async (req, res) => {
  const rows = await db
    .select({
      user_id: users.user_id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      role: users.role,
      active: users.active,
      created_at: users.created_at,
    })
    .from(users)
    .orderBy(asc(users.role), asc(users.name));
  res.json(rows);
});

// POST /api/users -> create an account. body: { name, email, password, phone?, role }
router.post('/', auth, role('admin'), async (req, res) => {
  const { name, email, password, phone } = req.body;
  if (!name || !String(name).trim()) throw httpError(400, 'Name is required');
  if (!isEmail(email)) throw httpError(400, 'Please enter a valid email');
  if (!password || String(password).length < 6) throw httpError(400, 'Password must be at least 6 characters');
  if (!ROLES.includes(req.body.role)) throw httpError(400, `Role must be one of: ${ROLES.join(', ')} (add dentists on the Dentists page)`);

  const [user] = await db
    .insert(users)
    .values({
      name: String(name).trim(),
      email: email.trim().toLowerCase(),
      password_hash: await bcrypt.hash(String(password), 10),
      phone: phone || null,
      role: req.body.role,
    })
    .returning({ user_id: users.user_id });
  res.status(201).json({ user_id: user.user_id, message: 'Account created' });
});

// PATCH /api/users/:id -> change role, switch on/off, or set a new password. body: { role?, active?, password? }
router.patch('/:id', auth, role('admin'), async (req, res) => {
  const id = toId(req.params.id, 'User');
  const [user] = await db.select().from(users).where(eq(users.user_id, id));
  if (!user) throw httpError(404, 'User not found');
  const changes: Partial<typeof users.$inferInsert> = {};

  if (req.body.role !== undefined && req.body.role !== user.role) {
    if (id === me(req).user_id) throw httpError(409, 'You cannot change your own role');
    if (user.role === 'dentist' || req.body.role === 'dentist') throw httpError(409, 'Dentist accounts are managed on the Dentists page');
    if (!ROLES.includes(req.body.role)) throw httpError(400, `Role must be one of: ${ROLES.join(', ')}`);
    changes.role = req.body.role;
  }
  if (req.body.active !== undefined) {
    if (id === me(req).user_id) throw httpError(409, 'You cannot switch off your own account');
    changes.active = req.body.active === true;
  }
  if (req.body.password !== undefined) {
    if (String(req.body.password).length < 6) throw httpError(400, 'Password must be at least 6 characters');
    changes.password_hash = await bcrypt.hash(String(req.body.password), 10);
  }
  if (Object.keys(changes).length === 0) throw httpError(400, 'Nothing to change');
  await db.update(users).set(changes).where(eq(users.user_id, id));
  res.json({ message: 'Account updated' });
});

export default router;
