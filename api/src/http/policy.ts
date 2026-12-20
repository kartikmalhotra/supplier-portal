import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { ObjectId } from 'mongodb';
import type { AuthContext } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { forbidden, unauthorized } from '../errors.js';
import type { Role } from '../types.js';
import { installEgressGuard } from './egressGuard.js';

/**
 * Authorisation is declared, not sprinkled. A route cannot be registered without an access rule,
 * and the rule is enforced by this wrapper before the handler runs. The same table drives the tests
 * in test/integration/policy.test.ts, which call every route without a token and with every wrong role.
 */
export type Access = { kind: 'public' } | { kind: 'roles'; roles: readonly Role[] };

const allow = (...roles: Role[]): Access => ({ kind: 'roles', roles });

export const PUBLIC: Access = { kind: 'public' };
export const BUYER = allow('buyer');
export const MANAGER = allow('manager');
export const STAFF = allow('buyer', 'manager');
export const SUPPLIER = allow('supplier');
export const ANY_USER = allow('buyer', 'manager', 'supplier');

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface RouteEntry {
  method: Method;
  path: string;
  access: Access;
  summary: string;
}

export type AuthedRequest = Request & { auth: AuthContext };
export type Handler = (req: AuthedRequest, res: Response) => unknown;
export type PublicHandler = (req: Request, res: Response) => unknown;

interface RouteOptions {
  /** Extra middleware that runs after authorisation, for example the upload parser. */
  after?: RequestHandler[];
}

export class PolicyRouter {
  readonly router = Router();
  readonly entries: RouteEntry[] = [];

  constructor(private readonly ctx: AppContext) {}

  public(method: Method, path: string, summary: string, handler: PublicHandler): void {
    this.entries.push({ method, path, access: PUBLIC, summary });
    this.router[method](path, handler);
  }

  get(path: string, access: Access, summary: string, handler: Handler, options?: RouteOptions): void {
    this.add('get', path, access, summary, handler, options);
  }
  post(path: string, access: Access, summary: string, handler: Handler, options?: RouteOptions): void {
    this.add('post', path, access, summary, handler, options);
  }
  put(path: string, access: Access, summary: string, handler: Handler, options?: RouteOptions): void {
    this.add('put', path, access, summary, handler, options);
  }
  patch(path: string, access: Access, summary: string, handler: Handler, options?: RouteOptions): void {
    this.add('patch', path, access, summary, handler, options);
  }

  private add(method: Method, path: string, access: Access, summary: string, handler: Handler, options?: RouteOptions): void {
    if (access.kind !== 'roles') throw new Error(`${method.toUpperCase()} ${path}: use public() for routes without sign-in`);
    this.entries.push({ method, path, access, summary });
    this.router[method](
      path,
      this.authenticate,
      this.authorize(access.roles),
      ...(options?.after ?? []),
      (req: Request, res: Response) => handler(req as AuthedRequest, res),
    );
  }

  /** Identity comes from the token; role and supplier come from the database, on every request. */
  private authenticate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.get('authorization');
    if (!header?.startsWith('Bearer ')) throw unauthorized();
    const userId = await this.ctx.tokens.verify(header.slice('Bearer '.length).trim());
    if (!ObjectId.isValid(userId)) throw unauthorized();
    const user = await this.ctx.c.users.findOne({ _id: new ObjectId(userId), active: true });
    if (!user) throw unauthorized('This account is not active.');
    if (user.role === 'supplier' && !user.supplierId) throw unauthorized('This account is not linked to a supplier.');

    const auth: AuthContext = {
      userId: user._id,
      email: user.email,
      name: user.name,
      role: user.role,
      locale: user.locale,
      ...(user.role === 'supplier' ? { supplierId: user.supplierId } : {}),
    };
    (req as AuthedRequest).auth = auth;
    if (auth.supplierId) installEgressGuard(this.ctx, req as AuthedRequest, res);
    next();
  };

  private authorize(roles: readonly Role[]): RequestHandler {
    return async (req, _res, next) => {
      const { auth } = req as AuthedRequest;
      if (!roles.includes(auth.role)) throw forbidden();
      // A blocked supplier keeps read access to its own history but can change nothing.
      if (auth.supplierId && req.method !== 'GET') {
        const supplier = await this.ctx.c.suppliers.findOne({ _id: auth.supplierId }, { projection: { state: 1 } });
        if (!supplier || supplier.state === 'blocked') {
          throw forbidden('SUPPLIER_BLOCKED', 'Your company is blocked. Contact your buyer.');
        }
      }
      next();
    };
  }
}
