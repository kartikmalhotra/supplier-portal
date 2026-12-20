import { z } from 'zod';
import { verifyPassword } from '../auth/passwords.js';
import type { AppContext } from '../context.js';
import { AppError, unauthorized } from '../errors.js';
import { ANY_USER, type PolicyRouter } from '../http/policy.js';
import { parse } from '../http/validate.js';
import { DEMO_PASSWORD } from '../seed/seed.js';
import { hex } from '../services/common.js';
import type { UserDoc } from '../types.js';

const loginBody = z.object({ email: z.string().trim().toLowerCase().pipe(z.email()), password: z.string().min(1).max(200) });

/** Slows down password guessing: ten failures per address and account in five minutes, then a pause. */
class FailureLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  assertAllowed(key: string): void {
    const entry = this.hits.get(key);
    if (entry && entry.resetAt > Date.now() && entry.count >= 10) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed sign-in attempts. Wait a few minutes and try again.');
    }
  }

  fail(key: string): void {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) this.hits.set(key, { count: 1, resetAt: now + 5 * 60_000 });
    else entry.count += 1;
  }

  clear(key: string): void {
    this.hits.delete(key);
  }
}

async function userView(ctx: AppContext, user: UserDoc) {
  const supplier = user.supplierId ? await ctx.c.suppliers.findOne({ _id: user.supplierId }, { projection: { name: 1, state: 1 } }) : null;
  return {
    id: hex(user._id),
    email: user.email,
    name: user.name,
    role: user.role,
    locale: user.locale,
    supplier: supplier ? { id: hex(supplier._id), name: supplier.name, state: supplier.state } : null,
  };
}

export function registerAuthRoutes(r: PolicyRouter, ctx: AppContext): void {
  const limiter = new FailureLimiter();

  r.public('post', '/auth/login', 'Sign in with a seeded account', async (req, res) => {
    const { email, password } = parse(loginBody, req.body);
    const key = `${req.ip}|${email}`;
    limiter.assertAllowed(key);
    const user = await ctx.c.users.findOne({ email, active: true });
    // Same answer for an unknown account and a wrong password.
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      limiter.fail(key);
      throw unauthorized('The email or password is not correct.');
    }
    limiter.clear(key);
    await ctx.audit.transaction(async (tx) => {
      tx.audit({
        actor: { kind: 'user', userId: hex(user._id), name: user.name, role: user.role, ...(user.supplierId ? { supplierId: hex(user.supplierId) } : {}) },
        action: 'auth.signed_in',
        entity: { type: 'user', id: hex(user._id) },
        ...(user.supplierId ? { supplierId: hex(user.supplierId) } : {}),
        data: {},
      });
    });
    res.json({ token: await ctx.tokens.sign(hex(user._id)), user: await userView(ctx, user) });
  });

  r.public('get', '/auth/demo-accounts', 'Seeded accounts for the sign-in page (demo mode only)', async (_req, res) => {
    if (!ctx.config.DEMO_MODE) {
      res.json({ demo: false, accounts: [] });
      return;
    }
    const users = await ctx.c.users.find({ active: true }).sort({ role: 1, email: 1 }).toArray();
    const accounts = await Promise.all(users.map((u) => userView(ctx, u)));
    res.json({ demo: true, password: DEMO_PASSWORD, accounts });
  });

  r.get('/auth/me', ANY_USER, 'The signed-in user', async (req, res) => {
    const user = await ctx.c.users.findOne({ _id: req.auth.userId });
    if (!user) throw unauthorized();
    res.json(await userView(ctx, user));
  });
}
