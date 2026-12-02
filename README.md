# ZEVRN — Vercel deployment package

This project contains a Vite + React storefront and an Express API exposed through `api/index.ts` for Vercel.

## Important production limitation

The current backend uses `better-sqlite3` and stores its database and uploaded images on the local filesystem. Vercel Functions have temporary, non-persistent storage (`/tmp`), so customer accounts, orders, inventory changes, admin changes, and uploaded images are **not safe for a live production store** in this configuration. The included Supabase code provides setup/status and sync helpers, but it does not replace the SQLite database for every request. Do not accept real customer payments or launch publicly until the backend has been migrated to persistent storage (for example, Supabase Postgres + Supabase Storage) and tested end-to-end.

## Deploy a preview on Vercel

1. Extract this ZIP and push the project folder to a GitHub repository.
2. In Vercel, choose **Add New → Project** and import that repository.
3. Keep Framework Preset as **Vite**.
4. Use these build settings:
   - Build command: `npm run build`
   - Output directory: `dist`
   - Install command: `npm install`
5. Deploy. The included `vercel.json` routes `/api/*`, `/uploads/*`, `/sitemap.xml`, and `/robots.txt` to the Express function in `api/index.ts`, and sends frontend routes to the Vite SPA.

## Environment variables

Add these in **Vercel → Project → Settings → Environment Variables**. Add them for the environments you use (Preview and/or Production).

| Variable | Required? | Notes |
|---|---|---|
| `SESSION_SECRET` | Yes before auth testing | Use a long random secret (at least 32 characters). |
| `ADMIN_PASSCODE` | Yes before admin testing | Set a strong, unique admin passcode. |
| `APP_URL` | Recommended | Your deployed origin, e.g. `https://zevrn.in` (no trailing slash). |
| `SUPABASE_URL` | For Supabase features | Supabase project URL. |
| `SUPABASE_SECRET_KEY` | For Supabase features | Server-only secret/service key; never use a browser-exposed variable. |
| `VITE_SUPABASE_URL` | Only if frontend code needs it | Public project URL; not a secret. |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Only if frontend code needs it | Publishable/anon key; never put a secret key here. |
| `RAZORPAY_KEY_ID` | When enabling Razorpay | Use test credentials first. |
| `RAZORPAY_KEY_SECRET` | When enabling Razorpay | Server-only; never expose to the browser. |
| `RAZORPAY_WEBHOOK_SECRET` | When enabling webhooks | Match the secret configured in Razorpay. |
| `SHIPROCKET_EMAIL` | Optional | Configure only after Shiprocket account setup. |
| `SHIPROCKET_PASSWORD` | Optional | Server-only. |
| `GEMINI_API_KEY` | If AI features are used | Server-side API key. |

Do not commit `.env` files or real credentials. `.env.example` is a template only.

## Domain setup

After the preview is verified, add `zevrn.in` and `www.zevrn.in` under **Vercel → Project → Settings → Domains**. Follow the exact DNS records Vercel displays at your domain registrar. Set `APP_URL` to the canonical domain you choose, then redeploy.

## Before accepting real orders

- Migrate all persistent data operations from SQLite to a managed database (Supabase Postgres is already represented by a starter schema in `supabase/schema.sql`, but application-wide migration is still required).
- Move product/admin image uploads to persistent object storage such as Supabase Storage; do not rely on `/tmp` or function-local files.
- Configure production Razorpay credentials and verify webhook signature handling.
- Set strong `SESSION_SECRET` and `ADMIN_PASSCODE` values.
- Test signup/login, admin access, product CRUD, inventory, checkout, payment success/failure, webhook retries, order tracking, refunds/returns, and mobile layouts.
- Remove demo/test products and seeded demo orders before launch.

## Local development

```bash
npm install
cp .env.example .env
npm run dev
```

The local development server runs the Express API and Vite together. `npm run build` builds the frontend for Vercel.
