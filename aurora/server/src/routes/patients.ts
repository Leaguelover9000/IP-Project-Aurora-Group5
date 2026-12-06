import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { users } from '../db/schema.ts';
import { auth, role } from '../middleware/auth.ts';
import { httpError, isEmail } from '../utils.ts';

const router = Router();

// GET /api/patients  (admin, receptionist) -> list of patients (used when booking for a walk-in patient)
router.get('/', auth, role('admin', 'receptionist'), async (req, res) => {
  const rows = await db
    .select({ user_id: users.user_id, name: users.name, email: users.email, phone: users.phone })
    .from(users)
    .where(and(eq(users.role, 'patient'), eq(users.active, true)))
    .orderBy(asc(users.name));
  res.json(rows);
});

// POST /api/patients  (admin, receptionist) -> create a patient account for a walk-in / phone-in patient
router.post('/', auth, role('admin', 'receptionist'), async (req, res) => {
  const { name, email, password, phone } = req.body;
  if (!name || !String(name).trim()) throw httpError(400, 'Name is required');
  if (!isEmail(email)) throw httpError(400, 'Please enter a valid email');
  if (!password || String(password).length < 6) throw httpError(400, 'Password must be at least 6 characters');

  const [user] = await db
    .insert(users)
    .values({
      name: String(name).trim(),
      email: email.trim().toLowerCase(),
      password_hash: await bcrypt.hash(String(password), 10),
      phone: phone || null,
      role: 'patient',
    })
    .returning({ user_id: users.user_id });
  res.status(201).json({ user_id: user.user_id, message: 'Patient added' });
});

export default router;
