# Admin → Countries and Admin → Players on phones (October 2026)

The owner approved a separate change for the two slowest admin pages on phones. It has three requirements:

- keep searching, bulk selection and every setting;
- keep the desktop design;
- measure before and after on desktop and on a phone.

## How it was measured

`node scripts/perf/admin-mobile.js --bench 9 [appDir]` runs the real server on the preview dummy data in Chromium. It reports the median of 9 runs.

- **Phone:** 390 × 844, touch, 4× slower CPU.
- **Desktop:** 1440 × 900.
- **"Open a page":** from the start of the navigation until the load event plus two frames.
- **"Open a Players row":** from the press on Manage until the row's tools are drawn. It is timed inside the page, once on the local server and once with a 130 ms network delay (the live round trip). On desktop the mouse rests on the row for 300 ms before the press, as it does before a real click.
- **"Before"** is `main` at c2dcb13, measured with the same script.
- The machine varies by about ±100 ms between runs on the phone profile.

## Results

| Device | Step | Before | After |
|---|---|---|---|
| Phone | open /admin (any admin page's floor) | 467 ms | 442 ms |
| Phone | open /admin/countries | 3,476 ms | **708 ms** |
| Phone | open /admin/players | 1,525 ms | **568 ms** |
| Phone | open a Players row | 215 ms | 356 ms |
| Phone | open a Players row, 130 ms network delay | 347 ms | 361 ms |
| Desktop | open /admin | 193 ms | 188 ms |
| Desktop | open /admin/countries | 602 ms | 631 ms (same design, within noise) |
| Desktop | open /admin/players | 339 ms | **190 ms** |
| Desktop | open a Players row | 58 ms | 59 ms |
| Desktop | open a Players row, 130 ms network delay | 56 ms | 51 ms (loaded while the mouse rests on the row) |

Elements on the page: Countries 4,894 → 4,649, and Players 3,763 → 1,032 (15 preview players; the saving grows with each row, about 180 elements per row).

The desktop layout is identical to `main`. Measured in Chromium against `main`, these sizes are the same:

- the Countries table and every column width;
- the first row and the page height;
- the Players rows and the opened row's tools.

## Where the phone time went

**Countries** (4,900 elements: 250 rows × 12 cells). On the phone, 2.2–2.6 s of the 3.2–3.5 s was **table layout**. A table lays out every row to size its columns, and the 12-column table was 1,303 px wide on a 390 px screen.

Once the rows were cards, **style** became the largest cost: about 0.5 s, roughly 0.1 ms per element against the site stylesheet. It grows with the number of elements that are not hidden.

**Players:** each closed row carried its full management tools, about 180–250 elements of forms and drop-downs, so 15 rows came to about 3,700 elements.

## What was tested

Phone, open /admin/countries. The figures come from separate runs, so compare within a group rather than across groups.

| Approach | Phone | Desktop | Keeps search, bulk selection, settings, desktop design? |
|---|---|---|---|
| As before (table) | 2.7–4.0 s | 0.6–0.7 s | yes |
| Cards under 760 px (`content-visibility: auto`) | 1.0–1.2 s | 0.6–0.7 s | yes |
| **Cards + first 40 drawn until "Show all"** (chosen) | **0.71–0.88 s** | 0.6 s | **yes**: every row stays in the page, so ticks, search and both Apply forms work as before |
| Pagination, 50 rows | 1.1 s | 0.28 s | no: ticks on other pages are lost, and desktop gets a pager |
| Pagination, 25 rows | 0.78 s | 0.28 s | no (as above) |
| First 30 rows + the rest in a `<template>` or as JSON, added later (virtualization) | 1.0–1.3 s | 0.3–0.6 s | no gain: parsing the rest still re-lays out the page frame by frame until the page has loaded; needs JavaScript |
| Cards in groups of 10, 25 or 50 with `content-visibility` | 1.0–1.1 s | 0.7–0.8 s | no gain: style cost follows the element count |
| `table-layout: fixed` | 3.7 s | 0.8 s | no gain |

Players:

| Approach | Phone | Keeps every function and permission? |
|---|---|---|
| As before (tools in every row) | 1.5–2.2 s | yes |
| **Tools loaded when a row is opened** (chosen) | **0.52–0.57 s** | **yes**: it serves the same HTML under the same permission |
| Pagination | no change with 15 players; already 25 per page | yes |

## What changed

**Admin → Countries**
- **Phone (under 760 px):** each country is a card: tick and name on one line, then the 10 settings, each labelled. There is no sideways scrolling.
- Only the first 40 cards are drawn until **Show all 250 countries** is ticked. This uses CSS only; every row stays in the page, so ticks are kept.
- Cards off screen are not laid out until scrolled to.
- **"Apply to all N shown"** now sends the search (`scope=shown`) instead of 250 hidden country codes. The server rebuilds exactly the list the page showed (`shownCountries`).
- **Desktop** keeps the table unchanged.

**Admin → Players**
- A closed row holds only a placeholder. Opening it (pressing its summary) loads `GET /admin/players/:id/tools`:
  - read only, under the page's own permission (`admin_panel`);
  - the same HTML as an open row, so staff ranks, permissions, balances and IPs are unchanged.
- Resting a mouse on a row for 80 ms loads it in advance, once.
- Without JavaScript, or if loading fails, the placeholder is a link to `?open=<id>`, where the server renders that row's tools as before.
- Every form posts to the same routes and returns to the open row.

## Still slow, and why

- **Every admin page has a floor of about 0.45 s** on this phone profile: the page frame, the stylesheet and the scripts. Countries is now about 0.25–0.4 s above it, mostly style for the 40 drawn cards and the hidden rows.
- Going lower means less style work per element: a smaller or scoped stylesheet for admin pages. That belongs to the broader frontend work, which the owner asked to keep separate.
- On a phone, **opening a Players row** now waits for its tools, about 0.36 s on this profile. On the live site, add the network round trip (about 130–150 ms); phones cannot preload on hover. The page itself opens about 1 s sooner.
