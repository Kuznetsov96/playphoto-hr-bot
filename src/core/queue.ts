import { Queue } from 'bullmq';
import { redis } from './redis.js';

export const QUEUES = {
    DEFAULT: 'default',
    BROADCAST: 'broadcast',
    REPORTS: 'reports',
    SUPPORT_AI: 'support-ai',
} as const;

export const defaultQueue = new Queue(QUEUES.DEFAULT, { connection: redis });
export const broadcastQueue = new Queue(QUEUES.BROADCAST, { connection: redis });
export const reportsQueue = new Queue(QUEUES.REPORTS, { connection: redis });
export const supportAiQueue = new Queue(QUEUES.SUPPORT_AI, { connection: redis });
export const queues = [defaultQueue, broadcastQueue, reportsQueue, supportAiQueue];
