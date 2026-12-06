import type { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.ts';

export type Role = 'patient' | 'dentist' | 'admin' | 'receptionist' | 'assistant';

// What the login token carries.
export interface AuthUser {
  user_id: number;
  name: string;
  role: Role;
  dentist_id: number | null;
}

// Step 1: check the login token. Adds req.user = { user_id, name, role, dentist_id }
export const auth: RequestHandler = (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: 'Please log in first' });
    return;
  }

  try {
    req.user = jwt.verify(token, config.jwtSecret) as AuthUser;
    next();
  } catch {
    res.status(401).json({ error: 'Your session expired. Please log in again.' });
  }
};

// Step 2: check the user's role. Example: role('admin', 'dentist')
export function role(...allowed: Role[]): RequestHandler {
  return (req, res, next) => {
    if (!req.user || !allowed.includes(req.user.role)) {
      res.status(403).json({ error: 'You are not allowed to do this' });
      return;
    }
    next();
  };
}

// The logged-in user, in routes that use auth().
export const me = (req: Request) => req.user as AuthUser;
