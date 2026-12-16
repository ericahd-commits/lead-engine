# Lead Engine

A web app that takes scraped business leads from a CSV file to an approved export, without any bot in the loop:

**upload CSV → match columns → normalize → dedupe → already in VICIdial / Close? → DNC check → human review → export batch → admin approval → CSV download**

This is Phase 0–1 of the Lead Engine briefing dated 24 Nov 2026. It writes to no outside system and spends nothing: no Close, no VICIdial, no Apify, no Google Places, no email finders. The one outside connection is optional and read-only: with `OCTOPARSE_API_KEY` set, it lists Octoparse tasks and reads the rows a task has already collected. With `VICI_API_URL`, `VICI_API_USER` and `VICI_API_PASS` set, each lead's phone number is also looked up in VICIdial (read-only, see below). What is already in Close is known only from export files uploaded to the app. Exports are CSV files that a person loads into Close or VICIdial by hand.

## What it does

| Step | What happens |
|---|---|
| Import | Upload a CSV (for example an Octoparse Desktop export). Every row is stored untouched in `raw_records`. You match the file's columns to lead fields; the matching is remembered per source name. A category column is also recognised by what it holds, whatever its name; when none was found, the Enrich page lets a reviewer pick the column for leads already in. |
| Scrape | Optional (`/scrape`). Pick an Octoparse task and its collected rows come in as an import, through the same column matching as a file. Admins can also see a task's inputs. Read-only: the app does not start a run, change a task or its keywords, or mark data as exported. Keywords, category and location are set inside the Octoparse task. |
| Normalize | Phone to E.164, website to its host, trimmed names and addresses. |
| Validate | A row missing a required field is kept, marked `invalid`, and shows why. |
| Dedupe | Against earlier rows of the same file and every lead already in the database. A duplicate links to the lead it repeats. A reviewer can overrule it with a reason. |
| Existing records | Upload a file exported from VICIdial or Close. A lead whose phone number is in one is marked `in_vici` or `in_close` and held back, at import and again whenever a new file is uploaded. It is a snapshot as of the export, matched on phone only. When no file is loaded the screens say the leads were not compared. |
| DNC | Numbers on an uploaded do-not-call list are `blocked_dnc`. Uploading a list re-checks every lead that can still be exported. Export checks again, live. |
| Review | Approve, reject (reason required) or mark "needs info", one lead or many. Every decision is stored. |
| Export | Approved leads go into a batch. The batch needs an admin's approval before its CSV can be downloaded. The first download marks the leads `exported`. |
| Delete | Deleting an import, a DNC list or a VICIdial / Close file is a request that an admin must approve. |

## Hands-free mode

Switched on in Settings (off by default). The app then moves leads along by itself every half minute
(`src/autopilot.ts`): it looks every lead up in VICIdial, enriches the ones that are left on Apify without a
per-run approval (never past the monthly limit), and puts approved leads in an export batch that waits for an
admin. That batch approval is the one human step. Everything the app does by itself is in the audit log under
`system` (`autopilot.*`).

Review has its own switch, "Approve leads automatically" (on by default, works with hands-free on or off): a
lead that was looked up in VICIdial and enriched is approved, and a business Google marks as permanently
closed is rejected. Left for a person: leads someone asked for more information on.

Enrichment also reads each place's newest Google reviews (100 by default, $0.0005 each; 0 in Settings reads
none) and the export carries the lead team's review columns (`GOOGLE_TITLE` … `PHONE_UNFORMATTED`).

## The approval rule

Nothing is exported or deleted without a person clicking approve.

- A gated action runs only if an `approvals` row exists that is approved, names the approving user, and carries a hash of exactly what was approved (`src/gate.ts`, `assertApproved`). The database refuses an approved row with no approver.
- The approval is tied to a snapshot. If a batch changes after it was approved, the approval no longer applies.
- Approving is only reachable from a signed-in admin's own form post. There is no API key, webhook or background job that can approve.
- `APPROVALS_REQUIRE_SECOND_PERSON=true` makes the approver a different person from the requester.
- `EXTERNAL_WRITES_ENABLED` is off by default. Nothing uses it yet; any future adapter that writes to or spends on an outside system must call `assertExternalWritesEnabled` first.

## Rules that are still open

These came from the old bot team and nobody has written them down. They are settings (Settings page, admins only), with starting values that are guesses, not confirmed business rules:

| Rule | Starting value | Briefing question |
|---|---|---|
| Required fields for a valid lead | business name, valid phone | 1 |
| Duplicate keys | same Google place ID, or same phone (decided 30 Nov 2026) | 3 |
| Shared websites ignored for dedupe | facebook.com, yelp.com and similar | 3 |
| Country for numbers with no country code | US | n/a |
| Who can approve | admins only (in code, `src/approvals.ts`) | 12 |
| Second approver required | off (env var) | 12 |

**DNC:** the app only compares numbers with the files uploaded to it. Which lists are legally required has not been decided here. When no list is loaded, every screen involved says the leads have not been scrubbed.

## Running it locally

```
npm install
copy .env.example .env      # set ADMIN_EMAIL and ADMIN_PASSWORD (10+ characters)
npm run dev
```

With no `DATABASE_URL`, the app uses a file database in `./.data` (PGlite, Postgres compiled to run in-process). That is for local work only; production refuses to start without `DATABASE_URL`.

```
npm test         # in-memory database, no network
npm run build    # type check
```

## Deploying to Railway

One service plus the Postgres plugin. No Redis, no worker, no cron yet: imports run inside the request, which is fine for files up to the row limit.

1. Create a Railway project from this repo and add Postgres.
2. Set the service variables: `DATABASE_URL` (reference the Postgres one), `NODE_ENV=production`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and optionally `APPROVALS_REQUIRE_SECOND_PERSON=true`.
3. Deploy. `railway.json` runs `npm run start`, which applies migrations, creates the first admin if there are no users, and serves on `PORT`. Health check: `/health`.
4. Sign in, then invite the team on the Users page. Each invite gives a signup link to pass on yourself (the app sends no email); the person sets their own password.

`ADMIN_PASSWORD` is only read while the users table is empty. Remove it from the variables after the first sign-in.

## Roles

| Role | Can |
|---|---|
| viewer | See everything |
| reviewer | Upload, match columns, review leads, upload DNC lists, build batches, request approval, download an approved batch |
| admin | All of that, plus approve or reject requests, change settings, manage users |

Accounts are managed on the Users page (admins only): invite by one-time signup link (7 days), change a role, make a password reset link (24 hours), deactivate or reactivate. Accounts are never deleted, so the audit log keeps who did what. Only a hash of a link is stored.

## Layout

```
src/config.ts            environment variables
src/db/                  database access, migrations (SQL files)
src/adapters/            outside services (Octoparse, read-only)
src/pipeline/            csv, column mapping, normalize, import + dedupe, DNC, VICIdial / Close files
src/reviews.ts           approve / reject / needs info / not a duplicate
src/exports.ts           batches, live eligibility check, CSV output
src/deletes.ts           deleting an import, a DNC list or a VICIdial / Close file
src/gate.ts              the approval check every gated action makes
src/approvals.ts         requesting and deciding approvals
src/auth.ts              accounts, passwords, sessions
src/server/              pages (Hono, server-rendered)
tests/                   pipeline, gates, and a full run through the pages
```

## Not built yet

Phases 2–6 of the briefing: a live read-only Close cross-reference (today it works from uploaded export files), a page of VICIdial campaigns and lists, scoring, direct export to Close / VICIdial, and starting a scrape from the app (running an Octoparse task or changing its keywords needs the Professional plan and writes to Octoparse). Each of those needs answers from the briefing's open questions first, and anything that writes to Close or VICIdial or spends money needs sign-off before it is built.

Google Places is not used as a lead source: Google's Places API policies say not to export or store its content (business names, addresses, phone numbers) for use outside its services, apart from place IDs. Someone who owns that decision has to confirm before it is built.

Also not handled: Excel (.xlsx) uploads (save as CSV first), email notifications (invite and reset links are copied and sent by hand).

## VICIdial, checked live (step 3)

With `VICI_API_URL` (VICIdial's Non-Agent API, ending in `non_agent_api.php`), `VICI_API_USER` and `VICI_API_PASS`
set, every lead in review or approved has its phone number looked up in VICIdial with `lead_search`. A number
found there, in any list, holds the lead back as "already in VICIdial", with the VICIdial lead id as the reason.

- It starts by itself after an import is processed, and from the Checks page. It runs in the background, about
  10 leads a second. A restart of the app stops it; the leads it had not reached stay waiting for the next check.
- A lead is "clear" only once it was actually looked up (`leads.vici_checked_at`). If VICIdial refuses or cannot
  be reached, the check stops and says why; no lead is marked clear because of an error.
- It is a snapshot at lookup time. An admin can send every lead through the lookup again from the Checks page.
- The check itself is read-only. Loading leads into a list is a separate, gated step (below).
- Do-not-call lists: the team keeps its DNC numbers as ordinary VICIdial lists (Z-DNC, DNCL, JAZZERCISE DNC and
  others). Settings holds the list IDs that count as do-not-call lists. For every number found, the app reads
  which lists it is in (`lead_field_info`, `list_info`); a number in one of those lists is blocked as DNC with the
  list's name, the rest are held back as already in VICIdial. Changing the setting re-sorts leads already looked up.
- Export batches still describe the DNC scrub by the uploaded DNC files only. A list that is not in VICIdial
  (federal or state) has to be uploaded as a file.
- The API user needs "Modify Leads" set to 1 in VICIdial for `lead_search` to be allowed.

## The lead filters (right after an import)

From Alonso's review of EricahTestList2 (16 Dec 2026), in `src/filters.ts`, changed by an admin on the
Lead filters page (`/filters`). In this order:

1. **Blocked words** (holistic, reiki): a lead with one anywhere in its name, category or website is never
   enriched or exported, even when its brand is approved.
2. **Franchise and corporate brands** (table `brands`, 83 from his list): a lead whose name holds a brand's name
   as whole words, or whose website is the brand's own, is held until an admin approves the brand. A name line
   starting with `=` has to be the whole name, for brands with ordinary names (My Gym, Life Time). Salon suites
   are matched by name only, because the stylists renting there link to the suite's site.

A held lead has the status `rejected` and `filter_hold` = `word` or `brand`; it is not looked up, enriched or
exported, and is listed on Not eligible. The filters run inside the import, before an enrichment run is made, on
every pass of the autopilot (which picks up Google's category and website after enrichment) and before a batch is
made. A lead is judged once per version of the rules (`filter_key`); changing a rule re-sorts every lead, both
ways. "Not this brand" on Not eligible lets one lead through. Two entries of the list, hospital-owned locations
and dermatology private-equity groups, name no brand, so they catch nothing until names or websites are added.

The app only reads Octoparse, so these leads are stopped at import, not kept out of the scrape itself.

## Splitting an export by industry (step 5)

When a scrape's approved leads are put into a batch, they are split into one batch per industry, the way the
VICIdial lists are: Fitness, Wellness, Beauty, Plumbing HVAC, Pet care, Medical imaging, and Other for leads that
fit none. Leads of an approved brand get a batch of their own. Each batch is approved and loaded by itself; the
Other batch is not sent for approval until someone asks. The app does not pick the VICIdial list.

A lead is placed by its Google category (the one enrichment read, then the one in the scraped file), then by its
name. With no category at all, the name is tried, then what its scrape was looking for. Massage and spas are
Wellness, medical spas and laser hair removal are Beauty. The words are in `src/topics.ts`; the switch is "Split
each export by industry" in Settings.

Before any of that, the Enrich page's "Waiting, by scrape" table counts every waiting lead by
the category in its scraped file (Fits / Does not fit / No category) against the scrape's own
industry, before money is spent on them. A mixed upload has no industry of its own, so it shows
how many of its leads belong to each industry instead. "Only its N beauty leads" (or fitness,
pet care, ...) makes a run of just those; the leads with no category are left for a full run,
since only enrichment can read a category for them.

Under it, each scrape has its own "Categories in ..." table: that scrape's waiting leads by the
category in its file (Gym 412, Hotel 88, ...). Tick the categories wanted (several at once if
wanted) and "Enrich the ticked categories" makes one run of them, from that scrape only. The
unticked categories of the scrape go to Not eligible unless the box is cleared. A long table is
folded to the categories with five leads or more.

## Loading a batch into VICIdial (step 5)

`src/viciLoad.ts`, the only place the app writes to an outside system. On an approved batch an admin names a
VICIdial list; the app reads the list and its custom fields and shows where each value will go. The load itself
runs only with `EXTERNAL_WRITES_ENABLED=true`, the batch's admin approval still matching, and an admin's click.

- Each lead is sent with `add_lead`, `duplicate_check=DUPSYS` and `custom_fields=Y`. A number VICIdial already
  has is not added; that lead is marked `in_vici`. A lead VICIdial will not take is marked rejected with the reason.
- Standard fields: phone, street, city, state, ZIP, email, owner name, `vendor_lead_code` = `LE<lead id>`. The
  business name and Google details go to the list's custom fields by label (`business`, `website`,
  `googlestars`, `googlereviewscount`, `Last30Days`, `1StarReviews`, `category`, `GmapLink`, or a field named
  like an export column).
- A list that lacks any of those eight fields gets them added, through the API (`update_list` with
  `custom_fields_add=Y`, one call per field), before the first lead is sent; the batch page says which ones
  beforehand. A list that already holds the same value under another label (`googlerating`) is left alone. For
  this the API user needs the "Custom Fields Modify" option as well; without it the load stops before any lead
  is sent and says so.
- The result per lead is kept on `export_batch_leads`. A load that stops half way leaves the batch approved;
  starting it again sends only the leads not yet sent. A list kept as a do-not-call list is refused.
- The API user needs `modify_leads` = 1, `modify_lists` = 1, "Custom Fields Modify" and user level 8.

## Enrichment (step 4)

Leads that passed the duplicate check (in review or approved) can be looked up on Apify's Google Maps Scraper
(`compass/crawler-google-places`), by Google place ID, or by name and address when a lead has none. It adds a
business email, Instagram and Facebook, Google rating and review count, whether Google marks the place as
permanently closed, and one owner or executive. The scraped fields are never changed; results are kept next to
them and added to the export file as extra columns.

- It costs money, so a run starts only after an admin approves it on Approvals ("spend"). The approval covers
  exactly those leads and a cost limit, and Apify is told to stop the run at that limit.
- Settings holds the monthly cap (default $25, not yet confirmed by the team) and the most one lead can cost
  (default $0.01: place $0.003 + website contacts $0.002 + one named person $0.005 on the current plan).
- If the business that comes back is not the lead's own (same place ID, or same name with the same address or
  phone), everything it returned is discarded. A named person is kept only when their email or company website
  is the business's own website.
- Set `APIFY_API_TOKEN` to connect. Without it no run can start.
- Not yet run against the live service from this app: the first real run should be a small one (the form has
  an "only the first N" box).
