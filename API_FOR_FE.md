# REWORE Backend API cho FE

Base URL local: `http://localhost:3001`

Swagger UI: `GET http://localhost:3001/api-docs`

Swagger JSON: `GET http://localhost:3001/api-docs.json`

## Quy uoc chung

- Body gui dang JSON: `Content-Type: application/json`.
- Cac API can dang nhap gui header:

```http
Authorization: Bearer <token>
```

- Response thanh cong thuong co dang:

```json
{
  "success": true,
  "data": {},
  "meta": {
    "total": 0,
    "page": 1,
    "limit": 10,
    "totalPages": 0
  }
}
```

- Response loi thuong co dang:

```json
{
  "success": false,
  "message": "Validation error",
  "errors": {}
}
```

- Phan trang: `page` mac dinh `1`, `limit` tuy API mac dinh `10` hoac `12`, backend gioi han toi da `50`.

## Enums

```ts
type Role = "BUYER" | "SELLER" | "ADMIN";

type ProductStatus = "ACTIVE" | "SOLD" | "AUCTION" | "INACTIVE" | "HIDDEN" | "REMOVED";

type ProductAvailabilityStatus = "upcoming_drop" | "available" | "held" | "sold";

type ProductCondition = "NEW" | "LIKE_NEW" | "GOOD" | "FAIR" | "POOR";

type AuctionStatus = "UPCOMING" | "LIVE" | "ENDED" | "CANCELLED";

type OrderStatus = "PENDING" | "PAID" | "SHIPPED" | "DELIVERED" | "CANCELLED" | "REFUNDED";
```

## Health

### `GET /health`

Public. Kiem tra server.

Response:

```json
{
  "status": "ok",
  "timestamp": "2026-09-05T00:00:00.000Z"
}
```

## Auth

### `POST /api/auth/register`

Public. Dang ky tai khoan moi va gui OTP email. Endpoint nay khong login ngay, khong tra token.

Body JSON cu van duoc ho tro neu FE da co URL anh san pham san:

```json
{
  "email": "user@example.com",
  "password": "Password123",
  "name": "Nguyen Van A"
}
```

Validate:

- `email`: dung format email
- `password`: toi thieu 6 ky tu
- `name`: toi thieu 2 ky tu

Response `201`:

```json
{
  "success": true,
  "message": "OTP sent to email",
  "email": "user@example.com",
  "requiresOtp": true
}
```

Loi hay gap:

- `400` neu email da duoc verify va da ton tai, hoac body sai.
- `429` neu dang ky lai email chua verify nhung vua gui OTP trong vong 60 giay.

Response `429`:

```json
{
  "success": false,
  "message": "Please wait before requesting another OTP",
  "retryAfter": 42,
  "requiresOtp": true,
  "email": "user@example.com"
}
```

### `POST /api/auth/verify-otp`

Public. Xac thuc OTP sau dang ky. Neu thanh cong thi FE luu token va coi nhu user da login.

Body:

```json
{
  "email": "user@example.com",
  "otp": "123456"
}
```

Validate:

- `email`: dung format email
- `otp`: chuoi gom dung 6 chu so

Response `200`:

```json
{
  "success": true,
  "token": "jwt-token",
  "user": {
    "id": "userId",
    "email": "user@example.com",
    "name": "Nguyen Van A",
    "avatar": null,
    "bio": null,
    "phone": null,
    "address": null,
    "role": "BUYER",
    "reputation": 0,
    "totalSales": 0,
    "totalBids": 0,
    "isVerified": true,
    "createdAt": "2026-09-05T00:00:00.000Z",
    "updatedAt": "2026-09-05T00:00:00.000Z"
  }
}
```

Loi hay gap:

- `400` validation, OTP sai, OTP het han, OTP da dung, hoac vuot qua 5 lan nhap sai.

Response loi OTP:

```json
{
  "success": false,
  "message": "Invalid or expired OTP"
}
```

### `POST /api/auth/resend-otp`

Public. Gui lai OTP cho email chua verify. De tranh leak email, neu email khong ton tai hoac da verify thi backend van tra success va khong gui OTP.

Body:

```json
{
  "email": "user@example.com"
}
```

Response `200`:

```json
{
  "success": true,
  "message": "OTP resent"
}
```

Response `429` neu goi lai qua nhanh:

```json
{
  "success": false,
  "message": "Please wait before requesting another OTP",
  "retryAfter": 42,
  "requiresOtp": true,
  "email": "user@example.com"
}
```

Response `410` neu pending registration da qua 6 phut va BE da xoa user chua verify:

```json
{
  "success": false,
  "message": "OTP expired. Please register again",
  "requiresRegister": true,
  "email": "user@example.com"
}
```

### `POST /api/auth/login`

Public. Dang nhap va lay JWT.

Body:

```json
{
  "email": "user@example.com",
  "password": "Password123"
}
```

Response `200`:

```json
{
  "success": true,
  "token": "jwt-token",
  "user": {
    "id": "userId",
    "email": "user@example.com",
    "name": "Nguyen Van A",
    "role": "BUYER"
  }
}
```

Loi hay gap: `400` validation, `401` sai email/mat khau.

Response `403` neu email/password dung nhung user chua verify email:

```json
{
  "success": false,
  "message": "Please verify your email before logging in",
  "requiresOtp": true,
  "email": "user@example.com"
}
```

### `GET /api/auth/me`

Auth required. Lay thong tin user hien tai tu token.

Response:

```json
{
  "success": true,
  "user": {
    "id": "userId",
    "email": "user@example.com",
    "name": "Nguyen Van A",
    "avatar": null,
    "bio": null,
    "phone": null,
    "address": null,
    "role": "BUYER",
    "reputation": 0,
    "totalSales": 0,
    "totalBids": 0,
    "isVerified": false,
    "sellerStatus": "NONE",
    "createdAt": "2026-09-05T00:00:00.000Z"
  }
}
```

### `POST /api/auth/logout`

Auth required. Backend khong blacklist token; FE chi can xoa token o client.

Response:

```json
{
  "success": true,
  "message": "Dang xuat thanh cong. Vui long xoa token phia client."
}
```

### Quen mat khau (3 buoc, dung ma OTP)

1. `POST /api/auth/forgot-password` — body `{ "email": "..." }`. Gui ma 6 so (het han sau 5 phut) ve email. Luon tra `200` chung de khong lo email nao da dang ky; `429` kem `retryAfter` (giay) neu bam gui lai qua som (cooldown 60s).
2. `POST /api/auth/verify-reset-otp` — body `{ "email": "...", "otp": "123456" }`. Dung ma thi tra `{ "success": true, "resetToken": "..." }` (hieu luc 10 phut). Sai/het han tra `400` `Invalid or expired code`; sai 5 lan thi ma bi khoa.
3. `POST /api/auth/reset-password` — body `{ "token": "<resetToken>", "password": "..." }` (>= 8 ky tu). `resetToken` ky bang hash mat khau cu nen chi dung duoc 1 lan.

Local dev chua cau hinh SMTP: ma OTP in ra console server voi prefix `[DEV OTP]`.

## Users

### `GET /api/users`

Auth required. Lay danh sach user.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `page` | number | `1` | Trang |
| `limit` | number | `10` | Toi da `50` |
| `search` | string | | Tim theo `name` hoac `email` |

Response:

```json
{
  "success": true,
  "data": [],
  "meta": {
    "total": 0,
    "page": 1,
    "limit": 10,
    "totalPages": 0
  }
}
```

### `GET /api/users/:id`

Public. Lay profile cua mot user.

Response:

```json
{
  "success": true,
  "data": {
    "id": "userId",
    "email": "user@example.com",
    "name": "Nguyen Van A",
    "avatar": null,
    "bio": null,
    "phone": null,
    "address": null,
    "role": "BUYER",
    "reputation": 0,
    "totalSales": 0,
    "totalBids": 0,
    "isVerified": false,
    "createdAt": "2026-09-05T00:00:00.000Z"
  }
}
```

### `PUT /api/users/:id`

Auth required. Chi chinh user cua minh, hoac `ADMIN`.

Body, tat ca field optional:

```json
{
  "name": "Nguyen Van B",
  "bio": "Mo ta ngan",
  "phone": "0900000000",
  "address": "HCM",
  "avatar": "https://example.com/avatar.png"
}
```

`bio`, `phone`, `address`, `avatar` gui `null` hoac chuoi rong de xoa. `name` toi thieu 2 ky tu, `bio` toi da 300 ky tu.

### Duyet mon do truoc khi len cua hang

Nguoi dung thuong (role `BUYER`) bam Ban do tai `/sell`: `POST /api/products` tao mon voi `status = PENDING_REVIEW`, shop tu tao o lan dang dau tien, role van la `BUYER`. Seller do admin cap (role `SELLER`) va admin dang thang `ACTIVE`.
- Mon `PENDING_REVIEW` / `REJECTED` / `HIDDEN` chi chu shop va admin xem duoc (`GET /api/products/:id` tra `404` cho nguoi khac), khong co trong danh sach cong khai, khong mua duoc.
- Admin: `GET /api/admin/products?status=PENDING_REVIEW`, `PATCH /api/admin/products/:id/approve`, `PATCH /api/admin/products/:id/reject` body `{ reason }` (luu o `reviewNote`).
- Nguoi ban thuong sua noi dung mon da duyet (khong chi doi gia) thi quay lai `PENDING_REVIEW`.
- Nguoi ban thuong dung chung cac API `orders?role=seller`, `PATCH orders/:id/status`, `seller/profile`, `seller/stats` voi seller do admin cap.
- Chua cau hinh Supabase thi khi chay dev anh luu o `server/uploads` va phuc vu tai `/uploads/product-images/...`.

### `POST /api/users/me/avatar`

Auth required. `multipart/form-data`, field `avatar` (JPG/PNG/WEBP, toi da 5MB). Tra ve user da cap nhat. Chua co anh thi client hien chu cai dau cua ten.

### `DELETE /api/users/me/avatar`

Auth required. Xoa anh dai dien cua chinh minh (`avatar = null`).

### `DELETE /api/users/:id`

Auth required. Chi `ADMIN`.

Response:

```json
{
  "success": true,
  "message": "User userId da duoc xoa"
}
```

## Products

### `GET /api/products`

Public. Lay danh sach san pham dang ban. Luu y backend chi tra ve product co `status = ACTIVE`; product dang dau gia co `status = AUCTION` se nam ben `/api/auctions`.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `page` | number | `1` | Trang |
| `limit` | number | `12` | Toi da `50` |
| `category` | string | | Loc theo category |
| `condition` | enum | | `NEW`, `LIKE_NEW`, `GOOD`, `FAIR`, `POOR` |
| `minPrice` | number | | Gia tu |
| `maxPrice` | number | | Gia den |
| `search` | string | | Tim trong `title`, `description`, `brand` |
| `sellerId` | string | | Loc theo nguoi ban |
| `sortBy` | enum | `newest` | `price_asc`, `price_desc`, `newest`, `popular` |

Response:

```json
{
  "success": true,
  "data": [
    {
      "id": "productId",
      "title": "Ao khoac vintage",
      "description": "Mo ta san pham",
      "price": 350000,
      "images": ["https://example.com/image.jpg"],
      "category": "Clothing",
      "condition": "LIKE_NEW",
      "status": "ACTIVE",
      "quantity": 1,
      "availabilityStatus": "available",
      "brand": "Levi's",
      "size": "M",
      "color": "Blue",
      "tags": ["vintage"],
      "viewCount": 0,
      "sellerId": "sellerId",
      "seller": {
        "id": "sellerId",
        "name": "REWORE Vintage",
        "shopName": "REWORE Vintage",
        "accountName": "Nguyen Van A",
        "avatar": null,
        "reputation": 0,
        "isVerified": true
      },
      "_count": {
        "wishlistItems": 0
      },
      "createdAt": "2026-09-05T00:00:00.000Z",
      "updatedAt": "2026-09-05T00:00:00.000Z"
    }
  ],
  "meta": {
    "total": 1,
    "page": 1,
    "limit": 12,
    "totalPages": 1
  }
}
```

### `GET /api/products/:id`

Public. Lay chi tiet san pham. Moi lan goi API nay backend tang `viewCount` len 1.

Response co them field `auction` neu san pham co phien dau gia.

### `POST /api/products`

Auth required. Tao san pham moi. Backend tu lay `sellerId` tu token.

Body:

```json
{
  "title": "Ao khoac vintage Levi's",
  "description": "Ao khoac chinh hang, con rat dep",
  "price": 350000,
  "category": "Clothing",
  "condition": "LIKE_NEW",
  "quantity": 1,
  "images": ["https://example.com/image.jpg"],
  "brand": "Levi's",
  "size": "M",
  "color": "Blue",
  "tags": ["vintage", "jacket"]
}
```

Required: `title`, `description`, `price`, `category`, `condition`.

Validate:

- `title`: toi thieu 3 ky tu
- `description`: toi thieu 10 ky tu
- `price`: so duong
- `condition`: `NEW`, `LIKE_NEW`, `GOOD`, `FAIR`, `POOR`
- `quantity`: optional, mac dinh `1`; neu FE gui thi bat buoc bang `1`

Neu FE upload file anh san pham moi, gui `multipart/form-data`:

| Field | Type | Required | Ghi chu |
| --- | --- | --- | --- |
| `title` | string | yes | |
| `description` | string | yes | |
| `price` | number/string | yes | |
| `category` | string | yes | |
| `condition` | enum | yes | `NEW`, `LIKE_NEW`, `GOOD`, `FAIR`, `POOR` |
| `quantity` | number/string | no | Neu gui phai bang `1` |
| `images` | file[] hoac string[] | no | File anh se upload Supabase; URL string cu van duoc ho tro |
| `productImages` | file[] | no | Alias rieng cho file anh san pham |
| `tags` | string[]/JSON/comma string | no | |

File anh san pham gioi han JPG/PNG/WEBP, toi da 5MB/file. Backend upload vao bucket public `product-images` va luu public URL day du vao `Product.images`.

Phi san: nguoi mua chuyen khoan cho san, san giu tien. Khi don **hoan tat** (`COMPLETED`), san tru `PLATFORM_FEE_PERCENT`% (mac dinh 5%) tren gia hang (`totalPrice`, khong tinh `shippingFee`) roi chuyen phan con lai cho seller. Seller khong phai nap hay tra tien truoc; dang san pham khong mat phi, khong con goi Free/Premium.

Phi duoc chot luc tao don (ca don mua ngay lan don tu dau gia) va luu tren `Order`: `platformFeeRate`, `platformFeeAmount`, `sellerPayoutAmount`. `payoutPaidAt` co gia tri khi admin da chuyen khoan cho seller (don cu truoc khi co phi se `null`, backend tinh bu luc admin chuyen tien).

Luu y: `availabilityStatus` khong nam trong body tao/sua san pham. Backend tu set mac dinh `available`; cac tinh nang Giu Hang/San Drop sau nay moi cap nhat field nay.

Luu y hien thi seller: cac response san pham public se tra `seller.name` la ten hien thi public. Neu seller da duoc approve va co shop, `seller.name = seller.shopName`; ten account goc nam trong `seller.accountName`.

### `PUT /api/products/:id`

Auth required. Chi chu san pham hoac `ADMIN`.

Body giong create product nhung tat ca field optional.

Luu y: khong gui `quantity` va `availabilityStatus` khi update; backend khong cho sua 2 field nay qua API product/update hien tai.

### `DELETE /api/products/:id`

Auth required. Chi chu san pham hoac `ADMIN`.

Response:

```json
{
  "success": true,
  "message": "San pham da duoc xoa"
}
```

## Auctions

### `GET /api/auctions`

Public. Lay danh sach phien dau gia.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `page` | number | `1` | Trang |
| `limit` | number | `10` | Toi da `50` |
| `status` | enum | | `UPCOMING`, `LIVE`, `ENDED`, `CANCELLED` |
| `category` | string | | Loc theo category cua product |

Response:

```json
{
  "success": true,
  "data": [
    {
      "id": "auctionId",
      "productId": "productId",
      "sellerId": "sellerId",
      "startPrice": 100000,
      "currentBid": 100000,
      "minIncrement": 10000,
      "startTime": "2026-09-05T10:00:00.000Z",
      "endTime": "2026-09-05T12:00:00.000Z",
      "status": "LIVE",
      "winnerId": null,
      "product": {},
      "seller": {},
      "_count": {
        "bids": 0
      },
      "createdAt": "2026-09-05T00:00:00.000Z",
      "updatedAt": "2026-09-05T00:00:00.000Z"
    }
  ],
  "meta": {
    "total": 1,
    "page": 1,
    "limit": 10,
    "totalPages": 1
  }
}
```

### `GET /api/auctions/:id`

Public. Lay chi tiet phien dau gia. Response co them `bids`, lay toi da 10 bid moi nhat, moi bid include `bidder`.

### `POST /api/auctions`

Auth required. Tao phien dau gia moi. Product phai ton tai va thuoc ve user dang nhap, tru `ADMIN`.

Body:

```json
{
  "productId": "productId",
  "startPrice": 100000,
  "minIncrement": 10000,
  "startTime": "2026-09-05T10:00:00.000Z",
  "endTime": "2026-09-05T12:00:00.000Z"
}
```

Required: `productId`, `startPrice`, `startTime`, `endTime`.

Validate:

- `startPrice`: so duong
- `minIncrement`: so duong, optional, default backend `10000`
- `startTime`, `endTime`: ISO datetime
- `endTime` phai sau `startTime`

Seller mo dau gia tu san pham da dang cua minh (khong can goi dac biet). Sau khi tao auction, backend update product status thanh `AUCTION`.

### `PATCH /api/auctions/:id/cancel`

Auth required. Chi seller cua auction hoac `ADMIN`. Khong huy duoc neu auction da `ENDED` hoac `CANCELLED`.

Sau khi huy, backend update product status ve `ACTIVE`.

Response:

```json
{
  "success": true,
  "message": "Phien dau gia da bi huy",
  "data": {}
}
```

## Bids

### `POST /api/bids`

Auth required. Dat bid cho phien dau gia.

Body:

```json
{
  "auctionId": "auctionId",
  "amount": 300000
}
```

Validate:

- Auction phai ton tai va co `status = LIVE`.
- User khong duoc bid auction cua chinh minh.
- Auction chua het `endTime`.
- `amount` phai >= `currentBid + minIncrement`.

Response `201`:

```json
{
  "success": true,
  "data": {
    "id": "bidId",
    "auctionId": "auctionId",
    "bidderId": "userId",
    "amount": 300000,
    "isWinning": true,
    "createdAt": "2026-09-05T00:00:00.000Z",
    "bidder": {
      "id": "userId",
      "name": "Bidder",
      "avatar": null
    }
  }
}
```

### `GET /api/bids/auction/:auctionId`

Public. Lay lich su bid cua mot auction.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `page` | number | `1` | Trang |
| `limit` | number | `20` | Toi da `50` |

### `GET /api/bids/my-bids`

Auth required. Lay lich su bid cua user dang nhap.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `page` | number | `1` | Trang |
| `limit` | number | `10` | Toi da `50` |

Response moi item include `auction`, trong `auction` include `product` voi cac field `id`, `title`, `images`, `category`.

## Orders

### `GET /api/orders`

Auth required. Lay danh sach don hang cua user dang nhap.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `role` | enum | `buyer` | `buyer` hoac `seller`; backend dung de loc `buyerId`/`sellerId` theo user hien tai |
| `status` | enum | | `PENDING`, `PAID`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `REFUNDED` |
| `page` | number | `1` | Trang |
| `limit` | number | `10` | Toi da `50` |

Response moi order include:

- `buyer`: `id`, `name`, `avatar`, `email`
- `seller`: `id`, `name`, `avatar`, `email`
- `product`: `id`, `title`, `images`, `category`, `price`
- `auction`: `id`, `currentBid`, `endTime`

### `GET /api/orders/:id`

Auth required. Lay chi tiet don hang. User phai la buyer, seller hoac `ADMIN`.

### `PATCH /api/orders/:id/status`

Auth required. Buyer, seller hoac `ADMIN` cua order deu co quyen update status theo code hien tai.

Body:

```json
{
  "status": "PAID"
}
```

Status duoc chap nhan: `PAID`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `REFUNDED`.

Ghi chu side effect:

- `PAID`: backend set `paidAt`.
- `SHIPPED`: backend set `shippedAt`.
- `DELIVERED`: backend set `deliveredAt`, tang `totalSales` cua seller, neu order co `productId` thi update product status thanh `SOLD`.

## Wishlist

### `GET /api/wishlist`

Auth required. Lay wishlist cua user dang nhap.

Query:

| Query | Type | Default | Ghi chu |
| --- | --- | --- | --- |
| `page` | number | `1` | Trang |
| `limit` | number | `12` | Toi da `50` |

Response moi item include `product`, trong `product` include `seller` va `_count.wishlistItems`.

### `POST /api/wishlist`

Auth required. Them product vao wishlist.

Body:

```json
{
  "productId": "productId"
}
```

Loi hay gap:

- `404`: san pham khong ton tai
- `409`: san pham da co trong wishlist

### `DELETE /api/wishlist/:productId`

Auth required. Xoa product khoi wishlist cua user dang nhap.

Response:

```json
{
  "success": true,
  "message": "Da xoa khoi danh sach yeu thich"
}
```

### `GET /api/wishlist/check/:productId`

Auth required. Kiem tra product da co trong wishlist chua.

Response:

```json
{
  "success": true,
  "isInWishlist": true
}
```

## Type goi y cho FE

```ts
type ApiListResponse<T> = {
  success: true;
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
};

type ApiItemResponse<T> = {
  success: true;
  data: T;
};

type ApiError = {
  success: false;
  message: string;
  errors?: Record<string, string[]>;
  stack?: string;
};

type User = {
  id: string;
  email: string;
  name: string;
  avatar: string | null;
  bio: string | null;
  phone: string | null;
  address: string | null;
  role: Role;
  reputation: number;
  totalSales: number;
  totalBids: number;
  isVerified: boolean;
  sellerStatus?: "NONE" | "PENDING" | "APPROVED" | "REJECTED" | "SUSPENDED";
  createdAt: string;
  updatedAt?: string;
};

type PublicSeller = {
  id: string;
  name: string; // Ten hien thi public, uu tien shopName neu seller da duyet
  shopName: string | null;
  accountName: string; // Ten account/user goc
  avatar: string | null;
  reputation: number;
  isVerified: boolean;
};

type RegisterOtpResponse = {
  success: true;
  message: "OTP sent to email";
  email: string;
  requiresOtp: true;
};

type VerifyOtpResponse = {
  success: true;
  token: string;
  user: User;
};

type ResendOtpResponse = {
  success: true;
  message: "OTP resent";
};

type OtpRequiredError = {
  success: false;
  message: "Please verify your email before logging in" | "Please wait before requesting another OTP";
  requiresOtp: true;
  email: string;
  retryAfter?: number;
};

type Product = {
  id: string;
  title: string;
  description: string;
  price: number;
  images: string[];
  category: string;
  condition: ProductCondition;
  status: ProductStatus;
  quantity: 1;
  availabilityStatus: ProductAvailabilityStatus;
  brand: string | null;
  size: string | null;
  color: string | null;
  tags: string[];
  viewCount: number;
  sellerId: string;
  seller?: PublicSeller;
  _count?: {
    wishlistItems: number;
  };
  auction?: Auction | null;
  createdAt: string;
  updatedAt: string;
};

type Auction = {
  id: string;
  productId: string;
  sellerId: string;
  startPrice: number;
  currentBid: number;
  minIncrement: number;
  startTime: string;
  endTime: string;
  status: AuctionStatus;
  winnerId: string | null;
  product?: Product;
  seller?: PublicSeller;
  bids?: Bid[];
  _count?: {
    bids: number;
  };
  createdAt: string;
  updatedAt: string;
};

type Bid = {
  id: string;
  auctionId: string;
  bidderId: string;
  amount: number;
  isWinning: boolean;
  bidder?: Pick<User, "id" | "name" | "avatar">;
  auction?: Auction;
  createdAt: string;
};

type Order = {
  id: string;
  buyerId: string;
  sellerId: string;
  productId: string | null;
  auctionId: string | null;
  totalPrice: number;
  shippingFee: number;
  status: OrderStatus;
  shippingAddress: string | null;
  note: string | null;
  paidAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  buyer?: Pick<User, "id" | "name" | "avatar" | "email">;
  seller?: Pick<User, "id" | "name" | "avatar" | "email">;
  product?: Pick<Product, "id" | "title" | "images" | "category" | "price"> | null;
  auction?: Pick<Auction, "id" | "currentBid" | "endTime"> | null;
  createdAt: string;
  updatedAt: string;
};

type WishlistItem = {
  id: string;
  userId: string;
  productId: string;
  product: Product;
  createdAt: string;
};
```

## Seller Application API

### GET /api/seller/reports

Chu shop (seller) hoac admin. Bao cao doanh thu tren cac don **da hoan tat** (`COMPLETED`), nhom theo thang dat hang. Query `months` (1-12, mac dinh 6).

Response `data`:

- `totals`: `{ orders, gross, fee, net, paidOut, pendingPayout }` — doanh thu gia hang, phi san, tien seller nhan, tien admin da chuyen / dang cho chuyen.
- `monthly`: `[{ month: "2026-11", orders, gross, fee, net }]` (du cac thang, thang khong co don = 0).
- `topProducts`: toi da 5 san pham co doanh thu cao nhat.
- `recentSettled`: 20 don hoan tat gan nhat kem `platformFeeAmount`, `sellerPayoutAmount`, `payoutPaidAt` de doi soat.

### GET /api/seller/stats

Chu shop (seller) hoac admin. Thong ke cho seller dashboard.

Response:

```json
{
  "success": true,
  "data": {
    "products": { "total": 12, "byStatus": { "ACTIVE": 8, "SOLD": 4 } },
    "orders": { "total": 6, "byStatus": { "PENDING": 2, "COMPLETED": 4 } },
    "revenue": { "total": 1500000, "thisMonth": 400000 },
    "platformFees": { "rate": 5, "total": 50000 },
    "payout": { "net": 950000, "pending": 380000 },
    "liveAuctions": 1,
    "recentOrders": []
  }
}
```

`platformFees.total`: tong phi da tru tren don `COMPLETED`. `payout.net`: tong tien seller nhan sau phi; `payout.pending`: phan chua duoc admin chuyen khoan.

Doanh thu tinh tu don co status `PAID`, `SHIPPED`, `DELIVERED`, `COMPLETED`.

Inventory cua seller: dung `GET /api/products?sellerId=<id>` (seller xem duoc ca san pham HIDDEN/SOLD). Don hang cua seller: `GET /api/orders?role=seller`.


### Diem uy tin va mo ban hang (ai cung ban duoc)

Moi tai khoan bat dau o **80 diem**. Diem do server tinh va ghi lai o bang `reputation_events` (idempotent theo don).

| Su kien | Diem |
|---|---|
| Nguoi mua khong thanh toan, don bi tu huy sau `UNPAID_ORDER_HOURS` (24h). Don da upload bill thi khong tu huy | -10 |
| Thang dau gia nhung khong thanh toan | -15 |
| Nguoi ban huy don da thanh toan (admin se hoan tien) | -10 |
| Nguoi ban khong giao hang qua `SHIP_DEADLINE_DAYS` (3 ngay) ke tu khi don duoc thanh toan | -10 |
| Giu hang het gio ma khong mua | -5 |
| Don hoan tat (`COMPLETED`) — cong cho ca nguoi mua va nguoi ban, toi da 100 | +2 |
| Admin dieu chinh thu cong (`POST /api/admin/users/:id/reputation`, bat buoc ghi ly do) | tuy y |

Nguong (cau hinh bang env, xem `.env.example`): dang ban / mo dau gia can `>= REPUTATION_MIN_TO_SELL` (60); tu `REPUTATION_MIN_TO_BUY` (40) tro len mua, giu hang, dat gia binh thuong. Duoi 40: van mua duoc nhung khong giu hang, khong dat gia dau gia, chi co mot don cho thanh toan cung luc (`403` kem message). Diem ve 0: khoa toan bo, moi API tra `403` voi `code: "REPUTATION_LOCKED"`, tru `GET /api/auth/me` va `GET /api/auth/reputation`; chi admin mo lai bang chinh diem.

Mo ban: khong con duyet seller. `POST /api/products` dung cho **moi user da xac thuc email** (khong bi khoa ban, du diem): shop (`SellerProfile`) tu tao o lan dang dau tien va role chuyen thanh `SELLER` (FE nen goi `GET /api/auth/me` lai). Nguoi ban moi (chua co don hoan tat) duoc dang toi da `NEW_SELLER_LISTING_LIMIT` (5) san pham; vuot qua tra `403` kem `requiresFirstSale: true`. Admin van co the khoa/mo ban hang qua `PATCH /api/admin/users/:id/role` (`BUYER` = khoa ban hang, `SELLER` = mo shop ho).

### Giu hang (hold) va tin nhan

**Giu hang** (`/api/holds`, can dang nhap): giu rieng mot mon do doc ban trong `HOLD_DURATION_MINUTES` (15) phut de nhan tin chot don va dat mua.
- `POST /api/holds` `{ productId }`: can diem >= `HOLD_MIN_REPUTATION` (70), toi da `HOLD_MAX_ACTIVE` (3) mon cung luc, khong giu duoc hang cua chinh minh. San pham chuyen `availabilityStatus = "held"` nen nguoi khac khong giu/mua duoc (`409`, `reason: "HELD_BY_OTHER"`). Cac `reason` loi khac: `LOW_REPUTATION`, `LIMIT_EXCEEDED`, `ALREADY_HELD`.
- `GET /api/holds/my`: cac luot giu dang hieu luc kem `meta { maxActive, durationMinutes, minReputation }`.
- `DELETE /api/holds/:id`: huy giu, mo lai san pham, **khong** bi tru diem.
- Het gio ma chua mua: server tu mo lai san pham (job chay moi 60s) va tru **-5** diem (`HOLD_EXPIRED`).
- Nguoi dang giu goi `POST /api/orders` de mua mon da giu (luot giu chuyen `CONVERTED`). `GET /api/products/:id` tra them `hold: { expiresAt, heldByMe } | null`.

**Tin nhan** (`/api/conversations`, can dang nhap): chat giua nguoi mua va shop, co the gan voi san pham. Web thang do moi vai giay (khong dung websocket).
- `POST /api/conversations` `{ sellerId, productId? }`: mo hoac tai su dung cuoc tro chuyen (`201` moi, `200` da co).
- `GET /api/conversations`: danh sach (moi nhat truoc) kem tin cuoi, san pham, `unread`.
- `GET /api/conversations/unread-count`: `{ unread }` cho huy hieu tren menu.
- `GET /api/conversations/:id/messages?after=<ISO>`: tin nhan cu den moi; mo cuoc tro chuyen coi nhu da doc; `after` chi lay tin moi.
- `POST /api/conversations/:id/messages` `{ body }` (toi da 1000 ky tu; toi da 8 tin / 10 giay, vuot qua tra `429`).
- Chi hai ben tham gia moi doc/gui duoc (`404` voi nguoi khac). Khong nhan tin duoc cho tai khoan bi khoa.

- `GET /api/auth/reputation`: `{ score, minToSell, minToBuy, newSellerListingLimit, rules, events[20] }`.
- `GET /api/orders/payment-info`: tai khoan chung cua san de nguoi mua chuyen khoan (`PLATFORM_BANK_NAME`, `PLATFORM_BANK_ACCOUNT_NUMBER`, `PLATFORM_BANK_ACCOUNT_NAME`); `configured=false` neu chua dien. Noi dung chuyen khoan: `RW-<8 ky tu cuoi ma don, viet hoa>`.
- Nguoi ban co the huy don o trang thai `PENDING`/`CONFIRMED`/`PAID` (`PATCH /api/orders/:id/status` `CANCELLED`). Don da thanh toan bi huy: admin hoan tien bang `POST /api/admin/orders/:id/refund`.
- Nguoi mua bam "da nhan hang" phai gui `COMPLETED` thi don moi hoan tat (tinh phi, cong diem, cho phep chuyen tien cho seller).
- Admin chi chuyen tien cho seller (`POST /api/admin/orders/:id/payout`) khi seller da dien ngan hang, so tai khoan, ten chu tai khoan o `PUT /api/seller/profile` (neu thieu: `409` + `missingBankInfo: true`).

## Luu y quan trong cho FE

- Flow register hien tai bat buoc verify OTP truoc khi login. User chua verify se bi xoa sau 6 phut neu khong xac thuc OTP, de email co the dang ky lai. Neu chua cau hinh SMTP, BE se tra `500` voi message `Unable to send OTP email`; local dev van in OTP ra console voi prefix `[DEV OTP]` de debug. Production can cau hinh `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_SECURE`.
- Backend upload anh san pham len bucket public `product-images` va luu public URL vao `Product.images`.
- Backend da co API buyer mua ngay (`POST /api/orders`) cho san pham 2hand quantity=1. Thanh toan van la chuyen khoan/VietQR thu cong, admin xac nhan payment sau.
- Hien tai backend chua co API ket thuc auction tu dong, chon winner, hay tao order tu auction winner.
- Hien tai backend chua co route cho review du model Prisma co bang `Review`.
- Role user mac dinh khi register la `BUYER`; chuyen thanh `SELLER` tu dong khi dang san pham dau tien (hoac khi admin mo shop ho).
- Phi san 5% (`PLATFORM_FEE_PERCENT`) duoc tru vao tien thanh toan cho seller khi don hoan tat; seller khong tra truoc, khong con goi Premium.
- Nen uu tien dung Swagger JSON `/api-docs.json` neu FE muon generate client tu OpenAPI, nhung docs nay da ghi them cac side effect/constraint trong code.

## Cart And Buy Now Flow

Sản phẩm 2hand luôn `quantity = 1`. Giỏ hàng KHÔNG giữ hàng. Nếu buyer A để sản phẩm trong giỏ nhưng buyer B mua trước, item trong giỏ của buyer A vẫn còn nhưng API trả `isAvailable=false` để FE hiện `Hết hàng`.

### GET /api/cart

Auth required.

```json
{
  "success": true,
  "data": [
    {
      "id": "cartItemId",
      "productId": "productId",
      "isAvailable": false,
      "unavailableReason": "SOLD",
      "product": {
        "id": "productId",
        "status": "SOLD",
        "availabilityStatus": "sold"
      }
    }
  ],
  "meta": { "total": 1, "page": 1, "limit": 20, "totalPages": 1 }
}
```

### POST /api/cart

Body:

```json
{
  "productId": "productId"
}
```

Chỉ add được khi product đang `status=ACTIVE` và `availabilityStatus=available`. Nếu đã sold/không khả dụng trả `409`.

### DELETE /api/cart/:productId

Xóa item khỏi giỏ hàng.

### GET /api/cart/check/:productId

```json
{
  "success": true,
  "isInCart": true,
  "item": {
    "id": "cartItemId",
    "isAvailable": true,
    "unavailableReason": null
  }
}
```

### POST /api/orders

Buyer mua ngay một sản phẩm.

Body:

```json
{
  "productId": "productId",
  "shippingAddress": "optional",
  "note": "optional"
}
```

Nếu mua thành công, backend chạy transaction:

```txt
Product.status=SOLD
Product.availabilityStatus=sold
Order.status=PENDING
Order.paymentStatus=UNPAID
Xóa item khỏi cart của buyer mua thành công
```

Nếu người khác đã mua trước, trả `409`:

```json
{
  "success": false,
  "message": "Sản phẩm đã được người khác mua mất",
  "availabilityStatus": "sold"
}
```

## Gói Premium của seller (bắt buộc để mở phiên đấu giá)

- `POST /api/auctions` trả `403 { code: "PREMIUM_REQUIRED" }` nếu seller chưa có gói Premium còn hạn.
- `GET /api/seller/subscription` → gói hiện tại, `effectivePlan`, `expiresAt`, `durationPricing`, `pendingRequest`.
- `POST /api/seller/subscription-requests` `{ durationMonths: 1|3|6|12 }` → tạo yêu cầu + `paymentInstruction` (VietQR, nội dung `RWPRO-xxxxxxxx`).
- `POST /api/seller/subscription-requests/:id/confirm-payment` → kiểm tra đã nhận tiền chưa.
- `POST /api/seller/subscription/cancel` → huỷ gói.
- SePay webhook tự kích hoạt khi nội dung có `RWPRO-xxxxxxxx` và đủ tiền; gia hạn cộng dồn vào hạn cũ.
- Admin: `GET /api/admin/subscription-requests`, `PATCH .../:id/approve`, `PATCH .../:id/reject` `{ reason }`.
- `/api/auth/me` có `sellerSubscriptionPlan`, `sellerSubscriptionExpiresAt`.

## Thanh toán trực tiếp cho seller và ví người bán

- Mua hàng: người mua chuyển khoản thẳng vào tài khoản ngân hàng của seller. `GET /api/orders/:id/payment-info` trả ngân hàng/số TK/tên của seller + `qrUrl` VietQR + nội dung `RW-xxxxxxxx`.
- `POST /api/orders/:id/buyer-paid` (người mua báo đã chuyển) → `buyerMarkedPaidAt`.
- `POST /api/orders/:id/confirm-payment` (seller xác nhận đã nhận tiền) → `paymentStatus=PAID`, `status=CONFIRMED`.
- Đơn mới không còn phí sàn theo đơn (`platformFeeAmount=0`). QR tổng của sàn chỉ dùng cho mua gói Premium (`RWPRO-`) và nạp ví (`RWTOP-`).
- Ví: `GET /api/wallet[?amount=]` → `balance`, `transactions`, `topup` (QR + nội dung `RWTOP-xxxxxxxx`). SePay webhook tự cộng ví, mỗi giao dịch một lần.
- Đăng bán (`POST /api/products`) trừ `PLATFORM_FEE_PERCENT`% giá từ ví. Lỗi: `402 WALLET_INSUFFICIENT` (ví không đủ), `400 BANK_INFO_REQUIRED` (chưa có tài khoản ngân hàng nhận tiền). Admin từ chối món → hoàn phí.
- Tài khoản role SELLER không mua được (`403 SELLER_CANNOT_BUY`).
