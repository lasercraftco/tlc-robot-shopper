# TLC robot shopper

Synthetic checkout monitor for thelasercraft.co. Every 30 minutes it takes the
top products through the Design Center on a laptop and one phone, uploads art,
taps Add to cart, confirms the storefront cart loads with the item, then clicks
Checkout and requires the Shopify checkout page to answer HTTP 200 with a
checkout form and the cart's subtotal. The full catalog runs nightly, plus the
**bulk-quote pay check**: it POSTs `/api/bulk-quote/<token>/pay` for the internal
test quote `BQ-ROBOTPAY` (no email on it; token in the `ROBOT_BULK_QUOTE_TOKEN`
secret). The server re-runs the catalogue rebuild + Shopify draft-order update,
which fails if the quote's variant ids have gone stale, and the robot loads the
Shopify invoice checkout it redirects to. It never pays or places an order.
Failures there alert right away (it has already retried once in-run), and stay
open until the next nightly run passes.

- Identifies itself with a `tlc_robot` cookie so its designs are auto-deleted
  and its clicks are excluded from analytics (design-center `src/lib/robot-shopper.ts`).
- Blocks every ad/analytics pixel, so it never counts as a shopper.
- A failure is retried once; two in a row (see Rotation) opens a `robot-down` issue and emails
  hello@thelasercraft.co. Recovery closes the issue and sends one all-clear.

Products live in `products.json`. Local run: `npm ci && npx playwright install chromium && ROBOT_ONLY=drinkware node robot.mjs`

## Device profiles (`ROBOT_DEVICES`, default `phone,laptop`)

| name | engine | what it is |
|---|---|---|
| `laptop` | Chromium | 1366x768 |
| `phone` | WebKit | iPhone 13 |
| `android` | Chromium | Pixel 7 |
| `inapp` | WebKit | iPhone 13 at 393x590 with an Instagram user agent. An approximation of the Instagram WebView, not the real thing |
| `small` | Chromium | 320x640 touch, 2x |

`rotate` means one of `android, inapp, small`, picked from the run index. The iPhone profile (`phone`) is never rotated: it runs every time.
`name:4` shops only 4 products on that profile, a different 4 each day.
The 30-minute run is `phone,laptop,rotate`; nightly is `phone,laptop,android,inapp:4,small:4`.

### Rotation and alerting

"Two failures in a row" still opens `robot-down`. Because the phone changes each
run, a phone failure is confirmed when the same product fails on a phone in the
next run too, or when that device fails again the next time it is checked (the
`robot-watch` issue remembers it until then).

## Phone checks (`ROBOT_MOBILE_CHECKS`)

`off` | `warn` (default: job summary only) | `enforce` (fail and alert). In
Actions, set the repository variable `ROBOT_MOBILE_CHECKS`; no code change.

After the price and checkout assertions, on phone profiles: cart fits the width;
cart fields are 16px or more; "View larger" and "Edit design" are 44px tall and
apart; 5 quick "+" taps add 5 (then "−" restores); framed photo ornaments (type
`photo-ornaments`, or `"editRoundTrip": true` in products.json) reopen from the
cart and go back to it. Once per phone profile: with the cookie banner showing,
the sticky design bar and both consent buttons are tappable (read-only).

## `ROBOT_DRY=1`

Device selection, rotation and the read-only cookie-banner check only. No
upload, design or cart, so no token needed:
`ROBOT_DRY=1 ROBOT_DEVICES=android,small,inapp node robot.mjs`

Unit tests: `npm test` (no network).
