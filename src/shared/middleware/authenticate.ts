import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import AppError from '../utils/AppError';
import catchAsync from '../utils/catchAsync';
import { isAccessTokenCurrent } from '../utils/sessionRevocation';

const authenticate = catchAsync(
  async (req: Request, _res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(401, 'AUTH_TOKEN_INVALID', 'No token provided');
    }

    const token = authHeader.split(' ')[1];

    let decoded: jwt.JwtPayload;
    try {
      decoded = jwt.verify(token, env.JWT_ACCESS_SECRET) as jwt.JwtPayload;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw new AppError(401, 'AUTH_TOKEN_EXPIRED', 'Token expired');
      }
      throw new AppError(401, 'AUTH_TOKEN_INVALID', 'Invalid token');
    }

    // A valid signature is not enough: the session may have been ended since
    // (logout, deactivation, password or role change). Still a 401, so the
    // frontend tries its refresh cookie, which works only if the session lives.
    if (!(await isAccessTokenCurrent(decoded))) {
      throw new AppError(401, 'AUTH_TOKEN_REVOKED', 'Session has ended');
    }

    req.user = {
      _id: decoded._id as string,
      firstName: (decoded.firstName as string) ?? '',
      lastName: (decoded.lastName as string) ?? '',
      roles: decoded.roles as string[],
      appAccess: decoded.appAccess as string[],
      permissions: decoded.permissions,
      candidateRef: (decoded.candidateRef as string | null) ?? null,
      clientRef: (decoded.clientRef as string | null) ?? null,
    };

    next();
  }
);

export default authenticate;
