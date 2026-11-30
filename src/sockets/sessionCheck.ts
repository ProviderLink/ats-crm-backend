import jwt from 'jsonwebtoken';
import type { Namespace, Socket } from 'socket.io';
import { env } from '../config/env';
import { isAccessTokenCurrent } from '../shared/utils/sessionRevocation';

/**
 * Looks the token's session up in the database during the handshake, before
 * socket.io tells the client it is connected. Doing it in the `connection`
 * handler instead would leave a gap in which the client's first messages
 * (`presence:subscribe`, `join:job`, sent on 'connect') arrive before any
 * handler exists and are lost.
 *
 * It never refuses the handshake itself: the `connection` handler closes a
 * socket whose session has ended (`sessionEnded`), as it already does for a
 * bad token. The frontend answers that server close by refreshing its token
 * and reconnecting, while a refused handshake (`connect_error`) would not be
 * retried.
 */
export const checkSessionOnHandshake = (namespace: Namespace): void => {
  namespace.use((socket, next) => {
    const token =
      socket.handshake.auth?.token ??
      socket.handshake.headers.authorization?.replace('Bearer ', '');
    let decoded: jwt.JwtPayload | null = null;
    try {
      decoded = token
        ? (jwt.verify(token, env.JWT_ACCESS_SECRET) as jwt.JwtPayload)
        : null;
    } catch {
      decoded = null;
    }
    // An invalid token is closed by the connection handler; nothing to look up.
    if (!decoded) {
      next();
      return;
    }
    isAccessTokenCurrent(decoded)
      .then(current => {
        socket.data.sessionCurrent = current;
      })
      .catch(() => {
        socket.data.sessionCurrent = false;
      })
      .finally(() => next());
  });
};

/** True when the handshake check found the session ended (or never ran). */
export const sessionEnded = (socket: Socket): boolean =>
  socket.data.sessionCurrent !== true;
