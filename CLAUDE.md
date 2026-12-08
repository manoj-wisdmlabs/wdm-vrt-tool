# CLAUDE.md

Stateless VRT microservice (Express 5 + Playwright + pixelmatch + Cloudinary), driven by a WordPress plugin. See README.md for architecture and docs/API.md for the API contract.

## Commands

```bash
npm run dev     # node --watch src/server.js
npm test        # node:test, in-memory storage + fake screenshots (no network/browser)
npm run lint    # eslint flat config
```

## Rules

- No local persistence: all images and metadata go through the storage provider (`src/services/storage`). Public IDs are built ONLY in `storage/keys.js`.
- `process.env` is read only in `src/config/index.js`; add new settings there and to `.env.example`.
- Request shapes live in `src/validators/vrt.schemas.js`; any API change must also update `docs/API.md` (the WordPress plugin depends on it).
- Services receive dependencies via constructor (see `buildContainer` in `src/app.js`), so keep them injectable for tests.
- Playwright version in `package.json` must match the Docker base image tag.
