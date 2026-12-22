# Chrome Web Store submission (AlterLab Connect)

Item `fmpbhepadibalnmjlpicknoalnnknnaj`, publisher `a554b103-bc9f-4d24-95bf-ee7bd5cc7764`.
Submitting for review and publishing are the owner's steps (owner decision 2026-12-19).

## How the release workflow treats the store
- `release.yml` builds the zip and **uploads it as the item's draft**. It does not submit.
- It skips the upload while a revision is `PENDING_REVIEW` (an upload would replace the draft under review).
- `cws_submit: true` (owner only) also submits. If Google answers `INVALID_ITEM_METADATA`, a Developer Dashboard field is missing; the job prints the checklist below.

## Why earlier releases failed
- **12 Nov 2026 (run 43328273702):** the legacy OAuth refresh token was rejected (`invalid_grant`). Fixed: the workflow now authenticates with the service account (`CWS_SERVICE_ACCOUNT_JSON`).
- **9 Dec 2026 (run 48237892110):** the upload succeeded and the publish call returned 400 `INVALID_ITEM_METADATA`. The item was `PUBLISHED_TO_TESTERS` 2.2.0 with no submitted revision. The owner then filled the Privacy tab and submitted 2.3.2 from the dashboard; the listing was still not public on 22 Dec.

## Dashboard fields Google checks (all required)
**Privacy tab**
- Single purpose.
- A justification for **every** permission in the submitted manifest. For 2.3.2: `cookies`, `activeTab`, `storage`, `alarms`, **`notifications`**, `sidePanel`, `contextMenus`, `scripting`, plus optional `webRequest`.
- A host permission justification: `https://alterlab.io/*` and `https://api.alterlab.io/*`, plus optional `https://*/*` and `http://*/*`.
- Remote code: No.
- Data usage disclosures, and the three certifications.
- Privacy policy URL: `https://alterlab.io/privacy#alterlab-connect`.

`notifications` justification (it is missing from the monorepo packet `devdocs/EXTENSION_STORE_LISTING_PACKET.md`):
> Shows a desktop notification when the user's AlterLab Hands agent asks for an approval or a credential, or when a Hands task the user started in their own browser needs access to a site (clicking it opens Chrome's permission prompt). No notification is sent for any other reason.

**Store listing tab:** description, category, language, 128 px icon, at least one 1280x800 screenshot.

**Account tab:** verified contact email.

The other justifications, the data-usage table and the listing copy are in the monorepo packet.
