// Loads .env for tests and points the app at the dedicated test database.
// Integration tests TRUNCATE tables, so they must never run against the development database.
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.UPLOAD_DIR = './storage/test-uploads';
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret-123456';
process.env.BETTER_AUTH_URL ??= 'http://localhost:3000';
