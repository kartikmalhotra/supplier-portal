import { jwtVerify, SignJWT } from 'jose';
import { unauthorized } from '../errors.js';

const ISSUER = 'supplier-portal';

/**
 * Local session tokens (HS256). A token proves identity only: it carries the user id and nothing else.
 * Role and supplier are read from the database on every request, so a role change, a deactivated
 * account or a blocked supplier takes effect at once instead of when the token expires.
 *
 * In production staff tokens come from the client's directory over OpenID Connect; this class is the
 * stand-in the brief allows for Part C.
 */
export class TokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly ttlHours: number,
  ) {
    this.key = new TextEncoder().encode(secret);
  }

  sign(userId: string): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime(`${Math.round(this.ttlHours * 3600)}s`)
      .sign(this.key);
  }

  async verify(token: string): Promise<string> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, algorithms: ['HS256'] });
      if (!payload.sub) throw new Error('no subject');
      return payload.sub;
    } catch {
      throw unauthorized('Your session is invalid or has expired. Sign in again.');
    }
  }
}
