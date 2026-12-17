import type { ConnectionOptions } from 'bullmq';

/** BullMQ connection from REDIS_URL (redis://[user:password@]host:port[/db]). */
export function redisConnection(url = process.env.REDIS_URL): ConnectionOptions {
  if (!url) throw new Error('REDIS_URL is not set (see .env.example)');
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null, // required by BullMQ workers
  };
}
