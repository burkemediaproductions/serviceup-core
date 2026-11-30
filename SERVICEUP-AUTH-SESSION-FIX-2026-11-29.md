# ServiceUp authentication/session update — November 29, 2026

## What changed

- An expired API token now sends the user to a clearly labeled sign-in screen instead of producing random content-loading or save errors.
- ServiceUp remembers the dashboard URL and returns the user there after a successful sign-in.
- Concurrent failed requests produce one session-expiration redirect.
- The selected tenant is preserved during reauthentication.
- Login errors now distinguish invalid credentials, temporary rate limiting, an unknown tenant dashboard, and a server failure.
- Login email addresses are trimmed and normalized.
- Active status matching is case-insensitive for existing user and tenant-membership records.
- A safe Render diagnostic/repair command was added for tenant user access.

## Deploy

Deploy the API and dashboard through the normal GitHub/Render/Netlify workflow. No database migration is required for this update.

## Check James's ASAS access

From the Render API shell, in the `api` directory:

```bash
npm run user:access -- --tenant asas-research --email JAMES_EMAIL
```

If the identity exists but its ASAS membership is absent or inactive:

```bash
npm run user:access -- --tenant asas-research --email JAMES_EMAIL --activate
```

This preserves an existing membership role. If the membership was missing, it creates an active Editor membership.

If a password reset is necessary, create a temporary password without placing it directly in the command arguments:

```bash
export SERVICEUP_RESET_PASSWORD='TEMPORARY_PASSWORD_AT_LEAST_12_CHARACTERS'
npm run user:access -- --tenant asas-research --email JAMES_EMAIL --activate --reset-password
unset SERVICEUP_RESET_PASSWORD
```

Ask the user to sign in with the temporary password. The successful ServiceUp login will synchronize the matching Supabase Storage identity.

## ASAS publishing verification

1. Save a harmless visible change to one published ASAS entry.
2. Confirm the save reports success and does not show a session-expiration message.
3. About 15 seconds later, Render should log `[site-publisher] requested rebuild for asas-research`.
4. Netlify should show a new deploy initiated by the ServiceUp build hook.
5. After the deploy is published, hard-refresh the live page and verify the change.
6. If step 3 is missing, verify `SERVICEUP_SITE_BUILD_HOOKS` contains an `asas-research` key and valid Netlify hook URL.
7. If step 3 succeeds but Netlify has no deploy, recreate the Netlify build hook and update the Render environment variable.

The earlier “editor is not updating” report may have been an expired session preventing the save. The steps above separate a failed save from a failed website rebuild.
