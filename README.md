# Polaris Content Studio

Use Node.js 24 and `npm ci` to install the Next.js application. Configure `.env.local` from `.env.example`. For a new MySQL database, use `deploy/mysql/init.sql`. Run `npm run dev` for local development.

## Upgrade an existing publishing installation

1. Pause new uploads and let the existing video queue finish. The new worker rejects jobs without a readable `targets.json` to prevent uploads to the wrong service. Reupload any interrupted video after confirming its target accounts.
2. Back up the database. Apply `deploy/mysql/migrations/2026-12-15-multi-publishing-engines.sql` as a MySQL administrator before starting the updated application and workers. Follow the instructions in the migration file.
3. Run `node scripts/check-feishu-notifications.mjs` with the application database settings to check the notification schema.

## Verify publishing changes

Run `node scripts/test-publish-platform.mjs` with Chrome installed to check account selection. Run `node scripts/test-multi-engine-publishing.mjs` to check engine isolation and media transfers with simulated services.

For `GET /api/social/post-status`, pass `engineId` alongside `postIds` when two engines use the same post ID. An unresolved ID returns a null status.
