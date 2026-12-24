import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/app';
import { serve } from './support/serve.js';

const server = await serve(app);

describe('GET /health', () => {
  it('returns ok status', async () => {
    const res = await request(server).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: 'engine' });
  });
});
