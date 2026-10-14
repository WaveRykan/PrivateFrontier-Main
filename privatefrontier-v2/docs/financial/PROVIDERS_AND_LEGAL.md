# Payment, payout and KYC providers, Israeli law and platform rules

Research notes as of 9 October 2026. **This is not legal advice.**

The research environment blocked direct access to several official pages (paypal.com,
stripe.com, adyen.com, tipalti.com, discord.com, roblox.com). Many findings therefore come
from search summaries of those pages and from secondary sources. Anything marked
*unverified* must be checked on the live page before it is relied on.

None of these providers is connected or activated, and no provider has approved TokenBlox.

## 1. Card and wallet payments (money in)

| Provider | TokenBlox model? | Key conditions | Source |
|---|---|---|---|
| PayPal | only with prior approval | The Acceptable Use Policy (AUP) counts "games of skill … whether or not legally defined as gambling", and any entry fee plus prize, as gambling. That needs pre-approval from PayPal Sales and proof that the operator can block the US and any place where it is illegal. | paypal.com/uk/legalhub/acceptableuse-full · paypal.com/ca/cshelp/article/what-gambling-activities-does-paypal-prohibit-help391 |
| Stripe | in practice no | The restricted list includes "games of skill with a monetary or material prize", including video-game tournaments. Prior approval is possible in theory, but start.gg had to stop paid entries in 2023. | stripe.com/us/restricted-businesses · insidersport.com (29 September 2023) |
| Adyen | unclear (restricted review) | "R" items need extra documentation. The gambling entry could not be seen (*unverified*). | adyen.com/legal/list-restricted-prohibited |
| Checkout.com | only with approval | Games of skill are "restricted" (enhanced due diligence), and are allowed only where they are legal for the operator and its customers. | support.checkout.com/hc/en-us/articles/15260165363602 |
| Nuvei | yes for licensed gaming; skill unclear | iGaming specialist (worked with the esports-betting operator Unikrn). Expect a licence or legal-opinion requirement. | nuvei.com posts · fintechfutures.com |
| Paysafe (Skrill, Neteller) | yes for licensed esports betting; otherwise unclear | Serves Luckbox. No public skill-game policy found (*unverified*). | paysafe.com news |
| Worldpay (Global Payments) | licensed operators; skill not verified | Underwrites case by case. | worldpay.com/en/industries/gaming |

**Card networks** (secondary sources, *unverified* in the rulebooks):

- **Visa:** card-not-present games of skill are a Tier 2 high-integrity-risk category under
  MCC 5816 in the Visa Integrity Risk Program. The acquirer must register the merchant.
- **Mastercard:** skill games are mapped to MCC 7994 with specialty merchant registration and
  fees.

Every mainstream acquirer will treat TokenBlox as high risk. Tokens bought by card that can
lead to a cash prize are exactly the pattern these policies describe.

## 2. Payouts (money out)

| Provider | TokenBlox model? | Notes |
|---|---|---|
| PayPal Payouts | only with approval | PayPal's gambling policy covers receiving winnings. Nothing Payouts-specific was found (*unverified*). |
| Stripe Connect | likely no | The same restricted list applies. |
| Tipalti | unclear, leaning no | Its acceptable-use policy limits consumer, stored-value and wallet use (*unverified* on gambling). |
| Trolley | unclear | No public policy found. Ask them directly. |
| Hyperwallet (PayPal) | unclear | Used for tournament payouts (Epic, KRAFTON). Expect PayPal-style approval. |

## 3. Identity, age and AML checks

**Owner decision (October 2026): KYC is not mandatory.** Players buy Tokens, play cash matches and
withdraw eligible winnings without sending identity documents. Identity may be asked for only where
a law, a payment provider or a specific compliance requirement needs it. None of the services below
is integrated. Sign-in stays Discord (server membership) and Roblox stays Bloxlink. The research is
kept for reference only.

- **Sumsub:**
  - iGaming and age verification products, with ID, liveness, and sanctions/PEP/adverse-media
    screening.
  - Published plans: about $1.35 per check (from $149 a month, no AML), or $1.85 per check
    (from $299 a month, with AML screening and monitoring).
  - Source: sumsub.com/pricing.
- **Veriff:**
  - About $0.80 per check on the Essential plan. PEP and sanctions screening, and ongoing
    monitoring, are reported as add-ons.
  - Third-party listings only (*unverified*). Its iGaming age workflow was not confirmed.

## 4. Israel

### Penal Law 5737-1977, sections 224–235

- A "prohibited game" is one where money can be won and the outcome depends **more on
  chance than on understanding or ability**.
- Both organising (section 225) and taking part (section 226) are offences.
- There is no licensing route for private skill-game operators. Only Mifal HaPais and Toto
  Winner are licensed.
- Blocking orders and banking restrictions are reported.
- Penalties: verify them against the current statute.

### Case law

- **Texas Hold'em** was judged a game of chance, assessed per single game from the view of an
  amateur.
- **Supreme Court, CA 476/17:** a non-binding remark suggested poker may not be chance.
- **Esports and 1v1 skill matches:** no ruling was found. Israeli esports leagues with prizes
  have run, but that is not legal clearance.

What this means for TokenBlox:

- Each Roblox game would be judged on whether one round between ordinary players depends
  mainly on skill.
- Games with random elements (random spawns, drops, chance-based items) are riskier.

### Money laundering

Under the Prohibition on Money Laundering Law 5760-2000, gambling offences are predicate
offences. If the activity were held illegal, its proceeds could count as laundered money.

### Consumer protection

The Consumer Protection Law 1981 (distance-sale cancellation and disclosure rules) and the
law on minors' transactions probably apply. **Ask counsel.**

## 5. Platform rules

- **Roblox:**
  - Its community rules reportedly forbid exchanging real money, Robux or items of value in
    connection with gambling, and third-party Robux trading.
  - No Roblox permission for off-platform cash competitions on Roblox games was found.
  - This is a material risk: terms, IP and minors. Get written permission or a legal review.
- **Discord:**
  - It bans wagering on outcomes "predominantly determined by chance" and any illegal
    gambling.
  - Brand partners may not promote gambling, especially to minors.
  - The TokenBlox Discord should not advertise cash matches.

## 6. Recommended order (after an Israeli gaming lawyer's opinion)

1. Checkout.com and Nuvei: they accept restricted or gaming merchants with enhanced due
   diligence.
2. Paysafe and Worldpay: established in gaming, but driven by licences.
3. PayPal (payments plus Payouts or Hyperwallet), through Sales pre-approval.
4. Adyen.
5. Stripe: do not count on it.

**KYC:** Sumsub (published pricing, iGaming product) or Veriff.

**What providers will ask for:**

- a legal opinion per country, including Israel, that each game is predominantly skill;
- the allowed-countries list and geo-blocking (Admin → Country Restrictions);
- KYC, 18+ and sanctions vendor contracts;
- an AML policy with a named responsible person;
- game rules, terms and responsible-play material;
- company and owner documents;
- expected volumes and chargeback controls;
- evidence of Roblox clearance;
- possibly a gaming licence.

**Biggest blockers:**

- the Israeli position on 1v1 skill matches for money;
- Roblox's position;
- no Israeli licence route.

Real money stays off until all of these are resolved and the owner approves.
