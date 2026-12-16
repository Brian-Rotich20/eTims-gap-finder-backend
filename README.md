# eTIMS Expense Gap Finder API

Fastify API for spreadsheet uploads, reconciliation, reporting, and authentication. It runs independently of the Next.js frontend, which proxies `/api/*` requests to this service.

## Local development

Copy `.env.example` to `.env` and set a local `BETTER_AUTH_SECRET`. Then run:

```sh
npm ci
docker compose up -d
npm run db:migrate
npm run dev
```

The API listens on port `4000` by default. The Compose configuration provides PostgreSQL on port `5433`, including a separate `etims_test` database. You can use `npm run db:local` in a separate terminal to start PostgreSQL without Docker. Run `npm test` against the dedicated database in `TEST_DATABASE_URL`. Use `npm run db:seed` to populate a demo workspace from `samples/`.

## Deploy on Render

Connect this repository as a Node web service and use the repository root. Set the build command to `npm ci --include=dev && npm run build`, the pre-deploy command to `node dist/db/migrate.js`, and the start command to `node dist/server.js`. Set the health check path to `/health`.

Set `NODE_ENV=production` and use the Render PostgreSQL internal connection URL for `DATABASE_URL`. Set `BETTER_AUTH_URL`, `TRUSTED_ORIGINS`, and `APP_URL` to the public frontend origin. Configure `BETTER_AUTH_SECRET` and a stable `FILE_ENCRYPTION_KEY` in Render. Mount a persistent disk at `/var/data` and set `UPLOAD_DIR=/var/data/uploads` to retain spreadsheets across deployments.
