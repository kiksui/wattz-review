# Deploy: Wattz Review & Reward backend (Google Apps Script)

This is the production API for the review-and-reward funnel. It runs as a
Google Apps Script **Web App**, backed by one Google Sheet and one Drive
folder that `setup()` creates for you. No local server, no hosting bill.

Do this once. Total time: about 10 minutes.

---

## 1. Create the Apps Script project

- Go to **script.google.com**
- Click **New project**
- Delete the placeholder `myFunction() {}` code in the editor
- Open `site/backend/Code.gs` in this repo, copy the whole file, paste it into the editor
- Click the project name top-left, rename it to **Wattz Review Reward Backend**
- Press **Ctrl+S** (or Cmd+S) to save

---

## 2. Run setup() once

- In the toolbar dropdown that lists functions, select **setup**
- Click **Run**
- **Authorize when prompted:**
  - "Authorization required" → **Review permissions**
  - Pick your Google account
  - You'll see an "unverified app" warning (normal for a script you wrote yourself) → click **Advanced** → **Go to Wattz Review Reward Backend (unsafe)**
  - Click **Allow**
- Run finishes in a few seconds. Check the log:
  - Click **Executions** (clock icon, left sidebar) or **View → Logs**
  - You should see the Spreadsheet ID/URL and Drive folder ID/URL printed
- **What setup() just did:**
  - Created a Google Sheet named **"Wattz Review Rewards"** with two tabs:
    - `Responses`: header row only (15 columns, exact contract order,
      including `review_text` + `keywords_ok` for the SEO keyword gate).
      If the sheet was created by an older 13-column Code.gs, just re-run
      `setup()` after pasting the new code: it rewrites the header in place
      (old rows keep working and gate as review_required, which is correct)
    - `Links`: header row + 3 dummy rows (`DUMMY-TNG-1/2/3`, status `unused`)
  - Created a Drive folder named **"Wattz Review Screenshots"**
  - Stored both IDs in Script Properties, so re-running `setup()` later is
    safe: it reuses the same sheet and folder instead of making new ones

**Bookmark the Spreadsheet URL from the log now**: that's where the real
reviews, phone numbers, and reward links will land.

---

## 3. Deploy as a Web App

- Click **Deploy** (top-right) → **New deployment**
- Click the gear icon next to "Select type" → choose **Web app**
- Fill in:
  - **Description:** `v1` (or today's date)
  - **Execute as:** **Me** (your Google account)
  - **Who has access:** **Anyone**
- Click **Deploy**
- Authorize again if asked (same click-path as Step 2)
- **Copy the Web app URL** (it ends in `/exec`). This is the value that
  goes into `API_URL` at the top of `index.html`'s page script.

**Re-deploying after an edit:** if you ever change `Code.gs`, you must
**Deploy → Manage deployments → edit (pencil) → New version → Deploy**.
Saving the script alone does NOT update the live `/exec` URL.

---

## 4. Paste in the 50 real TNG links

- Open the Spreadsheet from Step 2, go to the **Links** tab
- Select the 3 dummy rows (`DUMMY-TNG-1` through `DUMMY-TNG-3`) and delete them
  (right-click the row numbers → **Delete rows**), or just overwrite them
- Paste your real links starting at **row 2**, one link per row, **column A only**
- For every row you add, set **column B (status)** to exactly `unused`
  (lowercase, no quotes)
- Leave **column C (allocated_to_phone)** and **column D (allocated_at)** empty,
  the script fills those in automatically when a link is claimed
- Row layout should look like:

  | tng_link | status | allocated_to_phone | allocated_at |
  |---|---|---|---|
  | https://... (real link 1) | unused | | |
  | https://... (real link 2) | unused | | |
  | ... | | | |

- You do **not** need to redeploy after editing the sheet: the script
  reads it live on every request.

---

## 5. Clear test data before launch

Once you've test-driven the funnel end to end (submit a review, upload a
screenshot, claim a reward) and you're happy it works, wipe the test rows
before sending the real link to customers:

- **Responses tab:** select all data rows (everything below the header row)
  and delete them. Keep the header row (row 1), do not delete or reorder it.
- **Links tab:** check that every row you plan to hand out is `status = unused`
  and `allocated_to_phone` / `allocated_at` are empty. If any test claims
  used up real links, either add fresh replacement links or reset a test
  row back to `unused` and clear its `allocated_to_phone` / `allocated_at` cells.
- Confirm the pool count looks right by opening in a browser:
  `<your /exec URL>?action=poolStatus` → should return
  `{"ok":true,"left":<number of unused rows>}`.

---

## Troubleshooting

- **`{"ok":false,"error":"server_error"}` on every call** → `setup()` was
  never run, or Script Properties got cleared. Re-run `setup()` (Step 2).
- **`{"ok":false,"error":"busy"}` occasionally** → two people claimed a
  reward at the exact same instant and one lost a 20-second lock race. The
  frontend should just retry; this should be rare in practice.
- **Web app URL stopped working after an edit** → you saved the script but
  didn't push a new deployment version. Redo Step 3's "New version" note.
- **Wrong Google account owns the sheet** → whichever account was signed in
  during Step 2/3 owns the spreadsheet and folder and receives the
  authorization prompts. Use the Wattz operating Google account, not a
  personal one, if screenshots/PII need to stay in the company Drive.
