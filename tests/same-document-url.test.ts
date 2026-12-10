import { expect, it } from 'vitest';
import { sameDocumentUrl } from '../src/api/tab.js';

it('treats default ports and a bare root slash as the same document', () => {
  expect(sameDocumentUrl('https://a.test/', 'https://a.test')).toBe(true);
  expect(sameDocumentUrl('https://a.test:443/home', 'https://a.test/home')).toBe(true);
  expect(sameDocumentUrl('http://127.0.0.1:8080/x?q=1', 'http://127.0.0.1:8080/x?q=1')).toBe(true);
});

it('distinguishes path, query, hash, port and origin', () => {
  expect(sameDocumentUrl('https://a.test/home', 'https://a.test/zh/home')).toBe(false);
  expect(sameDocumentUrl('https://a.test/x?q=1', 'https://a.test/x?q=2')).toBe(false);
  expect(sameDocumentUrl('https://a.test/x#a', 'https://a.test/x#b')).toBe(false);
  expect(sameDocumentUrl('http://127.0.0.1:1/x', 'http://127.0.0.1:2/x')).toBe(false);
  expect(sameDocumentUrl('https://a.test/x', 'https://b.test/x')).toBe(false);
});
