import type { QueueOptions } from "bullmq";

export const queueOptions: QueueOptions = {
  connection: { url: process.env.REDIS_URL! },
};
