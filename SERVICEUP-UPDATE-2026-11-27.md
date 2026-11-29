# ServiceUp Update — November 27, 2026

## Included updates

### Explicit public-content security

- Added `public_read_enabled` to content types.
- New content types are private by default.
- Anonymous API requests can only read entries when both conditions are true:
  1. The content type explicitly permits public reading.
  2. The entry is published.
- Pages, Articles, Stories, Resources, and Insights with the standard singular/plural slugs are enabled during migration for backward compatibility.
- CRM types such as Surrogates, Intended Parents, Journeys, Matches, and Documents remain private.
- Quick Builder now includes a clear public-reading checkbox.
- Tenant imports and exports preserve the setting.

### Authentication and API hardening

- Removed the `changeme` JWT fallback.
- Production and development now require a JWT secret of at least 32 unpredictable characters.
- Added security headers with Helmet.
- Added login rate limiting: 10 failed attempts in 15 minutes per originating address; successful logins do not consume the limit.
- Tenant settings updates now require the new `settings.manage` permission. Administrators retain their existing permission bypass.

### Configurable list search and filters

- List Views can enable or disable live search.
- Administrators can select the fields included in search.
- Search placeholder text is configurable.
- List Views can add any number of field/taxonomy filters.
- Filter controls support dropdowns, multi-select dropdowns, checkboxes, and radio buttons.
- Taxonomy filters load current tenant terms automatically.
- Search and multiple filters work together and include a Reset action.
- Search/filter configuration lives inside the List View JSON, so tenant exports, imports, and reusable packs carry it automatically.
- Horizontal scrolling remains independently configurable per view.

## Deployment steps

1. Back up the current repository/deployment.
2. Copy or commit the updated files from this package.
3. In Render, confirm `JWT_SECRET` exists and contains at least 32 unpredictable characters **before deploying**. Do not change a working secret unless you intentionally want to invalidate current sessions.
4. Deploy the API so the new dependencies are installed.
5. Open the Render Shell in the API directory and run:

   ```bash
   npm run migrate
   ```

   The expected new migration is:

   ```text
   APPLY 011_security_hardening.sql
   ```

6. Deploy the dashboard through the normal Netlify/Git workflow.
7. In **Quick Builder**, confirm public website types have “Allow published entries from this type to be read publicly” enabled. Keep every CRM/private type disabled.
8. Configure per-view search and filters under **Settings → List Views**.

## Important compatibility note

The migration automatically enables public reading for these standard slugs:

- `page`, `pages`
- `article`, `articles`
- `story`, `stories`
- `resource`, `resources`
- `insight`, `insights`

Any custom public content type with another slug must be enabled manually in Quick Builder after deployment. This secure default prevents an internal or CRM type from becoming public merely because an entry is marked Published.

## Verification completed

- API tests: 34 passing
- Dashboard production build: passing
- Existing unfinished/source changes from the supplied ZIP were preserved.

