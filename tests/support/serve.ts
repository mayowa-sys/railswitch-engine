import { createServer, type RequestListener, type Server } from 'node:http';

/**
 * A server for supertest, bound to 127.0.0.1. Given an app, supertest listens on
 * every address instead, and on macOS another program already using that port on
 * 127.0.0.1 then answers the test's request.
 */
export async function serve(app: RequestListener): Promise<Server> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.unref();
}
