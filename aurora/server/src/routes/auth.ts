import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { dentists, users } from '../db/schema.ts';
import { config } from '../config.ts';
import { auth, me, type AuthUser } from '../middleware/auth.ts';
import { httpError, isEmail } from '../utils.ts';

const router = Router();

// POST /api/auth/register  -> create a patient account
router.post('/register', async (req, res) => {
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
  res.status(201).json({ user_id: user.user_id, message: 'Account created. You can log in now.' });
});

// POST /api/auth/login  -> returns a token and the user's role
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) throw httpError(400, 'Email and password are required');

  const [user] = await db.select().from(users).where(eq(users.email, String(email).trim().toLowerCase()));
  if (!user || !(await bcrypt.compare(String(password), user.password_hash))) {
    throw httpError(401, 'Wrong email or password');
  }
  if (!user.active) throw httpError(403, 'This account has been switched off. Please contact the clinic.');

  let dentistId = null;
  if (user.role === 'dentist') {
    const [d] = await db.select({ dentist_id: dentists.dentist_id }).from(dentists).where(eq(dentists.user_id, user.user_id));
    dentistId = d ? d.dentist_id : null;
  }

  const payload: AuthUser = { user_id: user.user_id, name: user.name, role: user.role, dentist_id: dentistId };
  const token = jwt.sign(payload, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
  res.json({ token, user: { ...payload, email: user.email } });
});

// GET /api/auth/me  -> info about the logged-in user
router.get('/me', auth, async (req, res) => {
  const [user] = await db
    .select({ user_id: users.user_id, name: users.name, email: users.email, phone: users.phone, role: users.role })
    .from(users)
    .where(eq(users.user_id, me(req).user_id));
  if (!user) throw httpError(404, 'User not found');
  res.json({ ...user, dentist_id: me(req).dentist_id });
});

// PUT /api/auth/me  -> change my own name and phone
router.put('/me', auth, async (req, res) => {
  const name = String(req.body.name ?? '').trim();
  if (!name) throw httpError(400, 'Name is required');
  if (name.length > 100) throw httpError(400, 'Name must be at most 100 characters');
  const phone = String(req.body.phone ?? '').trim();
  if (phone.length > 20) throw httpError(400, 'Phone must be at most 20 characters');
  await db.update(users).set({ name, phone: phone || null }).where(eq(users.user_id, me(req).user_id));
  res.json({ message: 'Your details were saved' });
});

export default router;
