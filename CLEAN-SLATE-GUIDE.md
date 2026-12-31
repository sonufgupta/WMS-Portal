# WMS Portal v2 — Clean Slate + Naya Design

## 1. Purana data delete kaise karein (ek hi baar)

Sidebar me sabse neeche **"Clean Slate (Delete All Data)"** button hai (laal).

1. Button dabaiye.
2. Authorization ke liye apna **Firebase login password** ya Firebase me configured **Admin PIN** (`wms_data/security_config/adminPinHash`) daaliye.
3. Confirm box me "OK" — bas.

Isse Firebase (`wms_data`) ke andar ka **sab kuch** permanently delete ho jata hai:

| Kya delete hota hai | Firebase node |
|---|---|
| Saare item names / products | `inbound_items`, `wos_items`, `product_weights` |
| Saare serial numbers (inbound + outbound) | `inbound_history`, `outbound_history` |
| Deleted serials ki list | `deleted_serials` |
| Stock, boxes, weight | (history se hi banta hai) |
| Damage register | `damage_records` |
| ODA register | `oda_records` |
| Email queue + history + config | `dispatch_email_queue`, `dispatch_email_history`, `email_config` |
| Running sessions | `active_inbound_session`, `active_outbound_session` |
| Speaker events + live alerts | `speak_event`, `live_alerts` |
| Saare saved devices | `devices` |
| Optional action PIN hashes | `security_config` (login password phir bhi kaam karta hai) |

**Note:** `wipeAllCloudData` poora `wms_data` node replace karke `{ reset_timestamp }` likhta hai, isliye `devices` bhi clear ho jaate hain. Reset ke baad user Firebase login se dobara sign in / access kar sakte hain.

Purana code sirf 8 node delete karta tha — damage, ODA, email config, devices, speak events reh jaate the. Ab poora `wms_data` replace hota hai, isliye ek bhi purana item name ya serial number nahi bachta.

## 2. Naya design (kya badla)

- **Naya design system** — indigo brand, clean slate neutrals, patli borders, halke shadows.
- **Tez load** — saari CDN scripts `defer` (page pehle dikhta hai), font/CDN ke `preconnect`.
- Sidebar: active item par pill + left indicator, collapse mode clean.
- Sticky header with blur, modern clock chip, theme toggle.
- Tables: sticky uppercase header, row hover, quiet scrollbars.
- Buttons/inputs/dropdowns/modals: ek hi consistent scale.
- Mobile: sidebar drawer, 1-column cards, table scroll, footer buttons full width.
- Dark mode bhi poora re-done.

## 3. Features

Sab purane features waise hi hain — inbound/outbound scanning, WOS inward, inventory, MIS, damage, ODA, email dispatch, device approvals, Excel export, barcode/QR. Sirf look aur data-reset badla hai.

## 4. Rollback

Naya version `main` branch par hai (commit `9fdabd5`). Purana version commit `88374e6` par hai.
Wapas jaana ho to GitHub par `88374e6` kholiye -> `index.html`, `style.css`, `app.js` download karke
wahi upload kar dijiye, ya `git revert 9fdabd5` chala dijiye.

## 5. Cache

Browser purani file na dikhaye, isliye versions bump hain: `style.css?v=2026-12-31a`,
`app.js?v=2026-12-31a`. Aage koi change karne par ye `?v=` badal dijiye.
