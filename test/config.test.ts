import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

it('defaults to the production Shukal address', () => {
  expect(loadConfig({}).apiBaseUrl.href).toBe('https://shukal.co.il/');
});

it('refuses a plain http API address except on localhost, without echoing the value', () => {
  expect(() => loadConfig({ SHUKAL_API_BASE_URL: 'http://secret-host.example' })).toThrow(
    /^Invalid configuration: SHUKAL_API_BASE_URL$/,
  );
  expect(loadConfig({ SHUKAL_API_BASE_URL: 'http://localhost:8080' }).apiBaseUrl.port).toBe('8080');
});
