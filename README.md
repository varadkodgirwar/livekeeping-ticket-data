# Ticket data sync

Every 30 minutes from 08:30 to 19:30 IST, GitHub Actions reads In Progress tickets and sends them to a private Google Sheet with a filter grid.

**This repo is public. Never commit data, passwords or keys, and never print private values in the script.**

## 1. Google Sheet
1. Create a new Sheet. Keep sharing on "Restricted".
2. Extensions > Apps Script. Paste `apps-script/Code.gs` into Code.gs. Add an HTML file named `Index` and paste `apps-script/Index.html`.
3. Project Settings > Script properties:
   - `SHEET_KEY`: a long random password you make up (30+ characters)
   - `ALLOWED_EMAILS`: your Google email
4. Run the `setup` function once and allow the permissions.
5. Deploy > New deployment > Web app. Execute as: **Me**. Who has access: **Anyone**. Copy the URL ending in `/exec`.
   "Anyone" is needed so GitHub can send data. Sending requires SHEET_KEY, and viewing requires a signed-in email from ALLOWED_EMAILS. Open the URL in a private window: it must say "Access denied".

## 2. GitHub
Create a public repo, upload these files (including the `.github` folder), then add under Settings > Secrets and variables > Actions:

| Secret | Value |
|---|---|
| `CRM_EMAIL`, `CRM_PASSWORD` | CRM login |
| `CRM_OWNER_ID` | your CRM owner id (in your old scripts) |
| `WEBVIEW_CODE` | same as your old repos |
| `SHEET_URL` | the `/exec` URL |
| `SHEET_KEY` | same as in Apps Script |

## 3. Test, in order
1. Actions > Ticket data sync > Run workflow, **Dry run ticked**, limit 5 (the defaults are unticked and 0 = all). Check the counts, and that "Company rows without an id" is 0.
2. Run again with Dry run **unticked**, limit 5. Compare the Sheet with the CRM.
3. Add the script property `GITHUB_TOKEN` (fine-grained token, this repo only, Actions: read and write), then run `startTimer` once in Apps Script. That timer starts every scheduled run.

After editing Apps Script, use Deploy > Manage deployments > Edit > New version, so the URL stays the same.
