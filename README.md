# HK Pipeline Order Check

A browser app that checks whether Hong Kong SFDC pipeline lines have been ordered with Zebra, can be filled from VAD stock, or qualify for a backend claim.

It reads four exports:

| File | Source | Used for |
|---|---|---|
| Pipeline report (`pipeline-*.xls`, HTML table) | SFDC | The lines to check |
| DSR (`HKTW_DSR_*.xlsx`) | Zebra | Orders booked, shipped and open (Zebra backlog). Only Hong Kong rows are used. |
| VAD inventory (`*_INV_*.xlsx`) | VSTECS, Chinetek, … | Free on-hand stock |
| VAD backlog (`*_BACKLOG_*.xlsx`) | VSTECS | Reseller orders waiting at the VAD |

Only Secure, Validate and Closed-Won lines are checked; Identify, Qualify, Closed-Lost and Closed-Other are ignored. Opportunities whose name ends in `-F` or `-R` (also `-F2`, `-R3` …: forecast and run-rate opps) are ignored too. By default the views show Secure with first ship in the current quarter. Validate, Won and other quarters can be switched on in the filters. Won lines are always matched, so orders and stock that Won deals already used are not offered to open ones.

The file type is detected from the column headers, so you can drop all files in at once. A new pipeline or DSR replaces the previous one. Inventory and backlog files replace the earlier file for the same VAD.

## Matching order

Each Secure, Validate or Closed-Won pipeline line is matched in this order. Every DSR quantity and every unit of stock is used once.

1. **Opp / PC.** A DSR line has the same Opportunity Number (or PC number) and part. The status is *Shipped* or *In Zebra backlog*.
2. **End user.** A DSR line has the same end user and part, and is not tied to another opp in the pipeline. If it has no PC, it is a backend claim.
3. **Stock order without PC.** A no-PC PO at the same VAD contains the opp's parts. Confidence is *high* at ≥60% basket coverage and *medium* at ≥40%. This is a backend claim.
4. **VAD stock.** Free on-hand stock is on hand − committed − VST backlog already shipped by Zebra. This is a backend claim.
5. **Preload.** A Zebra open order without PC that is not tied to a VST reseller order. This is a backend claim.

The indicative claim is (standard unit − deal unit) × qty. The standard unit comes from the DSR line value or the VAD inventory price. The deal unit is the SFDC schedule amount ÷ qty.

## Run it

Open `app/index.html` in a browser, or serve the folder:

```sh
cd app && python3 -m http.server 8000   # http://localhost:8000
```

Uploaded data and manual decisions stay in the browser (IndexedDB and localStorage). Nothing is sent to a server. The page loads SheetJS from cdnjs to read `.xlsx` files.

### Optional seed data

To open the app with a data set already loaded, generate `app/initial-data.js` locally:

```sh
python3 -I tools/build_initial_data.py app/initial-data.js path/to/pipeline.xls path/to/DSR.xlsx path/to/*_INV_*.xlsx path/to/*_BACKLOG_*.xlsx
```

`app/initial-data.js` contains customer data and is git-ignored. **Do not commit it.** This repository is public.

## PC justification

`app/pc-justification.html` writes the justification text for a New PC or a Repeat PC. Fill the blanks and press **Copy**.

- **New PC:** customer contact, customer demand (WMS, Asset Management, Staff Card), Zebra product and competitor.
- **Repeat PC:** previous repeat PC number and customer contact.

For the competitor, pick a brand (Honeywell, TSC, Chainway, Urovo, Evolis). The page suggests a model for each Zebra product you typed, by product class (for example TC53 → rugged touch mobile computer → Honeywell CT47). TSC's mobile computers are Bluebird models. Evolis covers card printers only (ZC series → Primacy 2 / Zenius / Badgy200, ZXP Series 9 → Avansia / Agilia). When every product typed is a card printer, the page picks Evolis by itself and puts the previous brand back if you change the products. The suggestions come from public product pages, checked 22 Oct 2026. Where no model was confirmed for a class, the page leaves it blank, so type it in. You can always edit the competitor model.

**Online copy.** The copy published on claude.ai also remembers each Zebra model when you press **Copy**. It stores only the model and the competitor picked, never contacts. A monthly routine looks up every remembered model and every product class on the web, and writes the results back. The page then uses those results before the built-in table, with a source link and the date checked. The procedure is in [`tools/UPDATE_COMPETITORS.md`](tools/UPDATE_COMPETITORS.md). The downloaded file has no database: it uses the built-in table only.

To get one file you can download and open without this repo:

```sh
python3 -I tools/build_pc_justification.py PC-Justification.html
```

Margins default to 5% / 12% (new) and 5% / 15% (repeat). The other Yes/No items keep the defaults under **Other items**.

## Tests

```sh
node tests/engine.test.js
node tests/pc-justification.test.js
```

The tests use synthetic fixtures only.

# HK PC Price Check

`app/pc.html` looks up price concession (PC) history before you submit a new PC, and suggests how much to raise the price.

It reads the SFDC **PC list** export (`*_PC_List-*.xls`, HTML table). Upload it or drop it on the page. The rows stay in the browser (IndexedDB).

The 地區 buttons above the tabs show Hong Kong (the default), Taiwan or both. PCs whose `Owner Sub Region` is China are Hong Kong PCs filed under the wrong region and count as Hong Kong. The choice applies to the PC history on every tab. The latest list price and standard discount always come from the newest PC in any region, and the uplift rules are the same for Hong Kong and Taiwan. Data loaded before this button existed has no region; upload the PC list again to use it.

| Tab | What it does |
|---|---|
| 加價檢查 | Pick a customer, paste the part numbers for the new PC (or leave blank for every part the customer has had). For each part: last approved PC price, the one before it, whether it was already raised, suggested uplift and price. |
| 產品紀錄 | Every PC for a part across customers, with lowest / median / highest approved price. |
| 客戶紀錄 | Every part a customer has had on a PC, first vs latest price and the trend. |
| PC Justification | The PC justification writer (`pc-justification.html`) as a tab. It works without a PC list. With one loaded, pick a customer and press 帶入 Repeat PC or 帶入 New PC: the previous PC# (the customer's newest granted PC, for the parts on the check tab when they have one), the contact and margins from the newest justification that names a contact, and for a new PC the demand, the products on the check tab and the last competitor. |
| 加價規則 | Edit the rates and the "already raised" test. Saved in the browser. |

The 中文 / English switch in the header changes the page language and is remembered in the browser. The justification text itself is always English.

Customers and parts can be typed or picked from dropdowns: customers list the 15 with the most PCs first, then all A–Z; parts are grouped by rule category, and the 加價檢查 tab can add the chosen customer's parts one by one. The 客戶紀錄 tab can hide parts with only one PC. A collapsible strip on 加價檢查 shows the current rules.

**How the uplift is worked out.** The baseline is the customer's latest Approved or Expired PC for the part (Pending too, if switched on). Each price-increase event is checked against it:

- Last PC before the event: the increase is not passed on yet, so the event's rate is added.
- Last PC after the event: compare it with the customer's last PC before the event. A rise of at least 0.5% means the increase was passed on. No rise means a PC was made after the increase without raising the price, so the event's rate is still added. No PC before the event means the first PC was already at the new list price.
- Several events not passed on are compounded (15% and 15% = 32.25%). When every event has been passed on, the RP rate applies.
- If the last PC is before an event but was already raised this year against the PC before it (for example ADC +2% ahead of October), that event gets the RP rate instead.

**List price changed: same total discount.** When the latest list price (newest PC with the same fulfillment type, any region) differs from the last PC's list price, the suggestion is the new list price at the last PC's total discount, not a rise on the old special price; the notice, cumulative target, events and RP do not apply. The row shows what the rules would have added. On by default; switch it off on the 加價規則 tab. The justification fill says the price keeps the last total discount.

**Supplies: 3% cumulative in 2026.** AIT supplies (Barcode and Card Supplies: labels, ribbons, cards) have their own category and a target for the year instead of the notice: the last PC should end up 3% above the customer's last PC before 2026-01-01. Only what is still missing is added (1% so far → about 1.98% more); at or above 3%, nothing; no PC in 2026, or none before it to compare with, gets the full 3%. The justification fill adds a supplies clause.

**Price notice (from 2026-11-26).** EMC main units, AIT printers and parts, and ADC follow the group notice instead of the events below. The last PC is compared with the customer's last PC before 2026-02-01: raised by at least the threshold → EMC +15%, AIT +2%, ADC +1%; otherwise (including no PC before February to compare with) → EMC +30%, AIT +5%, ADC +5%. A last PC on or after the notice date already follows it, so nothing is added. The justification fill states the increase applied, as the notice asks: after the previous PC# for a repeat PC, under Other Comments for a new one. Everything is editable on the 加價規則 tab.

Default events and rates (all editable on the 加價規則 tab):

| Category | 2026-03-19 | 2026-10-05 | Already raised (RP) |
|---|---|---|---|
| EMC mobile computers (Mobile Computing) | 15% | 15% | 15% (less if margin allows; ask the sales manager) |
| MC33XXR, TC22R | | 15% | 3% |
| RFID Fixed Readers and accessories | | 5% | 3% |
| RFID HH Readers (not MC33XXR / TC22R) | | 5% | 3% |
| ADC scanners (Adv Data Capture) | | 4% | 1% |
| AIT printers, supplies and parts | | 3% | 1% |
| EMC accessories, services, RFID OH readers, other | | | |

2026-03-19 is the first PC in the HK PC list that carries the new EMC list prices. That increase covers EMC only, not RFID handhelds. A category with no rate at all uses the list-price change since the last PC, taken from the newest PC in the file that carries the part. The table says so, and warns when that list price predates the latest event.

**Standard net price.** The PC list's `Discount` column is the standard discount: standard net = list × (1 − Discount). It differs by part and fulfillment type, so the app uses the newest PC with the same fulfillment type as the customer's last PC. When the suggested price is at or above the new standard net price, the row says no PC is needed.

```sh
node tests/pc-engine.test.js
```

### Offline single file

```sh
python3 -I tools/build_pc_check.py PC-Price-Check.html
```

`PC-Price-Check.html` has the scripts inlined and loads nothing from the internet: no Google Fonts (system fonts instead) and no SheetJS, since the SFDC PC list is an HTML table the browser reads by itself. To read real `.xlsx` files too, add `--xlsx path/to/xlsx.full.min.js`. The file holds no customer data; the PC list is uploaded in the browser and stays there. Open it from disk, or host it as below.

To open with a PC list already loaded, add `--pc Cyrus_PC_List-….xls` (the SFDC export). The list is built into the file, so that file holds customer data: never commit or share it. A list uploaded later in the same browser replaces the built-in one; the times are compared from the export's file name.

### Host on Google Cloud (private)

Cloud Storage can serve the file only to signed-in Google accounts that you grant access, with no public bucket and no load balancer:

```sh
gcloud storage buckets create gs://BUCKET --location=asia-east2 --uniform-bucket-level-access --public-access-prevention
gcloud storage cp PC-Price-Check.html gs://BUCKET/pc-price-check.html --content-type=text/html
gcloud storage buckets add-iam-policy-binding gs://BUCKET --member=user:NAME@DOMAIN --role=roles/storage.objectViewer
```

Open `https://storage.cloud.google.com/BUCKET/pc-price-check.html` while signed in with that account. Use `--member=domain:DOMAIN` for a whole Workspace domain. To publish an update, run the `cp` again.

For a site on its own URL that only your organization can open, serve the file from Cloud Run and turn on Identity-Aware Proxy instead.

### Deploy to Cloud Run

```sh
GCP_PROJECT=my-project tools/deploy_cloud_run.sh
```

It builds the offline page, packs it with `deploy/cloudrun/` (nginx on port 8080) and runs `gcloud run deploy --source` in `asia-east2`, open to anyone with the URL. That is safe because the page holds no data: the PC list stays in each browser. Set `GCP_SA_KEY_B64` to a base64-encoded service account key to sign in without `gcloud auth login`. The key is written outside the uploaded folder and deleted afterwards.

To let Claude deploy from a cloud session, run `tools/gcp_setup_cloudshell.sh PROJECT_ID` once in Cloud Shell (the project needs billing). It enables the APIs, creates the `claude-deployer` service account and prints `GCP_PROJECT` and `GCP_SA_KEY_B64`; add both as environment variables in the Claude environment settings and start a new session. Delete the key in the console when you no longer need it.

### PC 申請準備 (PC request prep)

The PC Price Check page also has a "PC 申請準備" tab (logic in `app/pc-prep.js`): paste an
email, get the parts, quantities and end customer, a recommended price per part from the
uplift rules, the SFDC justification text and the import CSV. It reads the APAC USD price
list from `app/price-list.js`, which holds Zebra pricing and is git-ignored: without it the
tab still works from the PC list, and a price list can be uploaded in the page.
