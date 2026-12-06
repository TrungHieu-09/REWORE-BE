# REWORE Admin Module

Base paths:

```txt
/admin
/api/admin
```

All endpoints require:

```txt
Authorization: Bearer <admin-token>
```

## Setup

Apply DB migration:

```bash
npx prisma migrate deploy
```

Create or update default admin:

```bash
npm run seed
```

Optional env for seed:

```txt
ADMIN_EMAIL=admin@rewore.local
ADMIN_PASSWORD=Admin@123456
ADMIN_NAME=REWORE Admin
```

## Seller Review

### GET /admin/sellers

Query:

```txt
status=pending|approved|rejected|suspended
page=1
limit=20
sortBy=createdAt|reviewedAt|shopName|status
sortOrder=desc
```

### GET /admin/sellers/:id

Returns seller profile detail with ID card signed URLs, user info, review admin, and status history.

`id-cards` is a private Supabase Storage bucket. The raw DB values are internal bucket paths, but this endpoint replaces:

- `idCardFrontUrl`
- `idCardBackUrl`
- `selfieUrl`

with signed URLs that expire after 5 minutes. FE should call this endpoint again when admin needs to reload expired images.

### POST /admin/users

Admin them nguoi dung moi kem role. Thay cho luong approve/reject ho so seller va `POST /admin/sellers` cu.

Body:

```json
{
  "email": "seller@rewore.vn",
  "name": "Nguyen Van A",
  "password": "Seller@123456",
  "phone": "0901234567",
  "address": "12 Nguyen Hue, Q1",
  "role": "SELLER",
  "shopName": "Vintage Corner"
}
```

Bat buoc: `email`, `name`, `password` (>= 8 ky tu). `role` la `BUYER` (mac dinh) hoac `SELLER`; khong tao duoc `ADMIN` qua API nay. Tai khoan duoc danh dau da xac thuc (`isVerified: true`) nen dang nhap duoc ngay. Neu `role = SELLER`, backend tu tao `SellerProfile` mac dinh (status `APPROVED`, plan `FREE`, khong KYC/ngan hang); `shopName` khong bat buoc (mac dinh la `name`). `409` neu email da co tai khoan (dung API doi role ben duoi). Ghi `AdminActionLog` (`USER_CREATE`). Tra `201` kem user (co `sellerProfile`).

### PATCH /admin/users/:id/role

Cap hoac thu hoi role seller cho tai khoan co san.

Body: `{ "role": "SELLER" | "BUYER", "shopName": "optional" }`

- `SELLER`: set role `SELLER`; tao `SellerProfile` mac dinh neu chua co, hoac kich hoat lai (`APPROVED`) neu truoc do bi thu hoi. Giu nguyen san pham/lich su cu.
- `BUYER`: set role `BUYER`, `SellerProfile` chuyen `SUSPENDED` (khong xoa du lieu).
- `409` neu user la admin hoac da co dung role do; `400` neu tu doi role cua chinh minh. Ghi `AdminActionLog` (`USER_GRANT_SELLER` / `USER_REVOKE_SELLER`) va `SellerStatusHistory`.
- Khoa/mo khoa tai khoan van dung `PATCH /admin/users/:id/ban|unban`.


## Users

### GET /admin/users

Query:

```txt
search=email-or-name-or-phone
status=active|banned
page=1
limit=20
sortBy=createdAt|email|name|role
sortOrder=desc
```

### PATCH /admin/users/:id/ban

Body:

```json
{
  "reason": "Fraudulent activity"
}
```

### PATCH /admin/users/:id/unban

Unbans a user. Admin cannot ban self.

## Products

### GET /admin/products

Query:

```txt
status=ACTIVE|SOLD|AUCTION|INACTIVE|HIDDEN|REMOVED
sellerId=user-id
page=1
limit=20
sortBy=createdAt|price|title|status|viewCount|availabilityStatus
sortOrder=desc
```

Response product includes read-only transaction fields:

```json
{
  "quantity": 1,
  "availabilityStatus": "available"
}
```

`status` is the admin moderation status. `availabilityStatus` is transaction availability for future hold/drop flows; admin APIs do not update it directly.

Product seller payload includes `seller.sellerProfile.shopName` so the admin UI can show shop name while still keeping account fields like `seller.name` and `seller.email` for review.

### PATCH /admin/products/:id/hide

Body:

```json
{
  "reason": "Listing violates marketplace policy"
}
```

Sets product status to `HIDDEN`.

Returns `409` if product has an active order (`PENDING`, `CONFIRMED`, `PAID`, `SHIPPED`).

### DELETE /admin/products/:id

Body:

```json
{
  "reason": "Counterfeit item"
}
```

Soft-removes product by setting status to `REMOVED`.

Returns `409` if product has an active order (`PENDING`, `CONFIRMED`, `PAID`, `SHIPPED`).

## Reports

### GET /admin/reports

Query:

```txt
status=open|resolved|dismissed
page=1
limit=20
sortBy=createdAt|status|resolvedAt
sortOrder=desc
```

### GET /admin/reports/:id

Returns report detail.

### POST /admin/reports/:id/resolve

Body:

```json
{
  "action": "warn",
  "note": "Seller was warned"
}
```

Allowed actions:

```txt
warn
suspend
dismiss
```

If `action=suspend`, backend finds the seller from report target and sets seller profile to `SUSPENDED`.

## Orders And Manual Payment

### GET /admin/orders

Query:

```txt
paymentStatus=UNPAID|PAID|REFUNDED
orderStatus=PENDING|CONFIRMED|PAID|SHIPPED|DELIVERED|COMPLETED|CANCELLED|REFUNDED
page=1
limit=20
sortBy=createdAt|totalPrice|paymentStatus|status|paidAt
sortOrder=desc
```

### PATCH /admin/orders/:id/confirm-payment

Manual confirmation for VietQR/bank transfer. Sets:

```txt
paymentStatus=PAID
paidAt=now
status=CONFIRMED if current status is PENDING
```

### POST /admin/orders/:id/refund

Body:

```json
{
  "reason": "Buyer refund approved"
}
```

Sets:

```txt
paymentStatus=REFUNDED
status=REFUNDED
```

## Stats

### GET /admin/stats/overview

Response data:

```json
{
  "total_users": 100,
  "total_sellers_approved": 12,
  "total_products": 80,
  "total_orders": 35,
  "gmv_total": 12500000,
  "pending_sellers_count": 4,
  "open_reports_count": 2
}
```

### GET /admin/stats/growth

Query:

```txt
range=week|month
```

Returns daily buckets:

```json
[
  {
    "date": "2026-09-12",
    "users_new": 3,
    "orders_new": 5,
    "gmv": 1500000
  }
]
```

### GET /admin/stats/top-sellers

Query:

```txt
limit=10
```

## Audit Log

Every admin mutation writes `AdminActionLog`:

```txt
SELLER_APPROVE
SELLER_REJECT
USER_BAN
USER_UNBAN
PRODUCT_HIDE
PRODUCT_REMOVE
REPORT_WARN
REPORT_SUSPEND
REPORT_DISMISS
ORDER_CONFIRM_PAYMENT
ORDER_REFUND
SELLER_SUBSCRIPTION_UPDATE
SELLER_SUBSCRIPTION_REQUEST_APPROVE
SELLER_SUBSCRIPTION_REQUEST_REJECT
```

## Selling Permission

After this module, selling APIs require either admin or approved seller:

```txt
POST /api/products
PUT /api/products/:id
DELETE /api/products/:id
POST /api/auctions
PATCH /api/auctions/:id/cancel
```

If seller profile is not approved:

```json
{
  "success": false,
  "message": "Seller profile must be approved before selling",
  "requiresSellerApproval": true,
  "sellerStatus": "NONE"
}
```

## Diem uy tin

Moi tai khoan bat dau o 80 diem, tu dong tang/giam theo hanh vi (xem `API_FOR_FE.md`). Nguoi dung ai cung dang ban duoc khi du diem; admin chi can thiep khi can.

### POST /admin/users/:id/reputation

Body: `{ "delta": -20, "reason": "Khieu nai tu nguoi mua" }` (`delta` nguyen khac 0, tu -100 den 100; bat buoc co `reason`). Diem bi chan trong 0..100. Ghi `reputation_events` (`ADMIN_ADJUST`) va `AdminActionLog` (`USER_REPUTATION_ADJUST`). Tra ve user kem `reputation` moi.

`PATCH /admin/users/:id/role` bay gio co nghia: `SELLER` = mo shop ho / mo khoa ban hang, `BUYER` = khoa ban hang (shop `SUSPENDED`, khong dang ban duoc du diem cao).

## Phi san

Khong con goi Free/Premium. San giu tien cua buyer, khi don `COMPLETED` thi tru `PLATFORM_FEE_PERCENT`% (mac dinh 5%) tren `totalPrice` roi chuyen phan con lai cho seller. Phi duoc chot luc tao don, luu o `orders.platformFeeRate` / `platformFeeAmount` / `sellerPayoutAmount`.

`GET /admin/stats/overview` tra them `platform_fees_total` (phi tren don `COMPLETED`) va `pending_payout_total` (tien con phai chuyen cho seller).

### POST /admin/orders/:id/payout

Admin ghi nhan **da chuyen khoan** phan tien (sau phi) cho seller. Chi ap dung khi `paymentStatus = PAID` va `status = COMPLETED`, chua co `payoutPaidAt`.

- `409` neu don chua hoan tat/chua thanh toan hoac da chuyen tien truoc do.
- Set `payoutPaidAt`; don tao truoc khi co phi san duoc tinh bu fee/payout luc nay. Ghi `AdminActionLog` (`ORDER_PAYOUT`).
- Seller phai co thong tin ngan hang day du (`bankName`, `bankAccountNumber`, `bankAccountName`) neu khong tra `409` + `missingBankInfo: true`.
- Sau khi da chuyen tien thi `POST /admin/orders/:id/refund` tra `409`.
- Don bi huy khi da thanh toan (seller huy) can admin `POST /admin/orders/:id/refund` de hoan tien cho buyer.
