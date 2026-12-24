import { describe, expect, it } from 'vitest';
import { nombaSignature, verifyNombaSignature } from '../../src/webhooks/nomba-signature.js';

// The worked example from Nomba's documentation.
const secret = 'SampleSignatureKey123';
const timestamp = '2025-09-29T10:51:44Z';
const published = 'q30yFZDyykoymBf9+mt1wz5UAuLk57raPGPHlGzIv00=';
const example = (responseCode: unknown) => ({
  event_type: 'payment_success',
  requestId: '9d3b6f1e-2c4a-4e8b-a7d5-1f0c3e9b8a26',
  data: {
    merchant: { userId: '3c8e1f72-5a9d-4b16-8e2f-7d4c0a9b6e53', walletId: '66f2a91c4be7d3a5c1e08b47' },
    transaction: {
      transactionId: 'API-VACT_TRA-3C8E1-a4f7c2d9-6b1e-4f38-9c5a-2e8d7b0f1c64',
      type: 'vact_transfer',
      time: '2025-09-29T10:51:44Z',
      responseCode,
    },
  },
});

describe('nombaSignature', () => {
  it.each(['', 'null', null, undefined])("matches Nomba's published example (responseCode %j)", (code) => {
    expect(nombaSignature(example(code), timestamp, secret)).toBe(published);
    expect(verifyNombaSignature(example(code), published, timestamp, secret)).toBe(true);
  });

  it('needs the signature and its timestamp', () => {
    expect(verifyNombaSignature(example(''), undefined, timestamp, secret)).toBe(false);
    expect(verifyNombaSignature(example(''), published, undefined, secret)).toBe(false);
    expect(verifyNombaSignature(example(''), published.toLowerCase(), timestamp, secret)).toBe(false);
  });

  it('copes with a malformed body', () => {
    for (const body of [undefined, null, 'x', { data: null }]) {
      expect(verifyNombaSignature(body, 'nope', timestamp, secret)).toBe(false);
    }
  });
});
