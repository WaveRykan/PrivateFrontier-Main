# Release runbook: PRs #48–#59 to tokenblox.site

One merge (#59 into `main`, which contains #48–#58), one production deploy. Nothing here
switches on real money, cash matches, withdrawals or legacy Tokens.

## 1. Before the merge (owner)

1. **Railway production service** (thorough-solace), Variables:
   - `NODE_ENV=production`
   - `LEDGER_SECRET` set and unchanged (if it is not set, the key is `data/ledger.key`; keep that file).
   - Not set: `TOKENBLOX_SANDBOX`, `TESTPAY_WEBHOOK_SECRET`, `FINANCE_DATABASE_URL` (`XSOLLA_*` and `PAYDO_*` are no longer used: Xsolla and PayDo were removed).
2. **Volume**: the service's data folder (`privatefrontier-v2/data`) is on a Railway volume.
   After the deploy the site checks this and logs `data_not_persistent` (critical) in
   Admin → Security if it is not.
3. **Backup**: Admin → Security → Backup now, then download that backup from the same page
   and keep it off Railway. If `LEDGER_SECRET` is not set, also copy `data/ledger.key`.
4. Note the current `main` commit (today `3b3550a`).

## 2. Merge and deploy

1. Mark #59 ready for review, merge with **Create a merge commit**.
2. Railway deploys `main`. Watch the deploy log for `TokenBlox V9 running`.

## 3. Check after the deploy (first 15 minutes)

- `/login` loads; you can sign in.
- Admin → Security: no critical integrity issue, no `data_not_persistent`.
- Three players' balances equal the backup (Admin → Players).
- Admin → Finance: real money **off**, launch checklist not complete, legacy Tokens **frozen**.
- Matches → Create: **Free** is offered (and is the only choice while paid matches cannot run);
  play one free match with a second account; the result shows and ratings move.
- Tournaments open; tickets and the Discord bot work.

## 4. Rollback (decide within the first hour)

The previous code reports entries written by the new code as "changed outside TokenBlox", so
a rollback is code **and** data together. Changes made after the deploy are lost.

1. Railway: redeploy the previous `main` commit (`3b3550a`).
2. Stop the site, then in a Railway shell: `node scripts/restore-backup.js <backup name>`
   (the script keeps the current file as `db.json.before-restore-<time>` and removes the
   ledger head so the restored ledger is accepted).
3. Start the site; check Admin → Security and three balances.

Later than the first hour: fix forward instead of rolling back.

## 5. After the merge

Close #48–#58 with "Included in #59".
