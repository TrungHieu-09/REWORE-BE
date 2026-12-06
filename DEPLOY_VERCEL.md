# Deploy REWORE lên Vercel (FE + BE)

Hai repo deploy thành **hai project Vercel riêng**:

| Project | Repo | Loại |
|---|---|---|
| `rewore-api` | REWORE-BE (thư mục `server`) | Express chạy dạng Serverless Function (`api/index.ts` + `vercel.json`) |
| `rewore-web` | REWORE-FE (thư mục `client`) | Next.js |

Database vẫn là Supabase Postgres đang dùng.

## 0. Trước khi deploy

1. **Supabase Storage (bắt buộc).** Trên Vercel không ghi được file lên ổ đĩa, nên ảnh tải lên phải lưu ở Supabase:
   - Supabase Dashboard → Storage → tạo bucket **`product-images`**, bật **Public**.
   - Project Settings → API: lấy `Project URL` và `service_role` key cho `SUPABASE_URL`, `SUPABASE_SECRET_KEY`.
   - Ảnh cũ trong thư mục `uploads/` vẫn được đóng gói kèm (xem `includeFiles` trong `vercel.json`) nên vẫn hiện.
2. **Migration.** Database đã chạy đủ migration. Nếu đổi sang database mới thì chạy `npx prisma migrate deploy` từ máy với `DATABASE_URL` của database đó.
3. **Commit + push** code server và client lên GitHub.

## 1. Project API (`rewore-api`)

Vercel → Add New → Project → chọn repo REWORE-BE.

- Framework Preset: **Other**. Build/Output để mặc định (script `vercel-build` tự chạy `prisma generate`).
- Environment Variables: copy toàn bộ từ `server/.env`, rồi chỉnh/thêm:
  - `CLIENT_URL` = domain web, vd `https://rewore-web.vercel.app` (nhiều domain thì phân cách bằng dấu phẩy).
  - `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (bước 0).
  - `CRON_SECRET` = một chuỗi ngẫu nhiên dài (vd tạo bằng `openssl rand -hex 32`).
  - `NODE_ENV=production`.
- Deploy xong, mở `https://<api>.vercel.app/health` phải thấy `{"status":"ok"}`.

## 2. Project Web (`rewore-web`)

Vercel → Add New → Project → chọn repo REWORE-FE.

- Framework Preset: **Next.js** (tự nhận).
- Environment Variables: `NEXT_PUBLIC_API_URL` = `https://<api>.vercel.app`.
- Sau khi có domain web, quay lại project API sửa `CLIENT_URL` cho đúng rồi Redeploy.

## 3. Việc định kỳ (đóng phiên đấu giá, hết hạn giữ hàng, huỷ đơn quá hạn)

Serverless không chạy `setInterval`, nên các việc này chạy qua `GET /api/cron/tick`.

- `vercel.json` đã khai báo Vercel Cron, nhưng **gói Hobby (free) chỉ cho chạy 1 lần/ngày**.
- Để chạy **mỗi phút miễn phí**, dùng <https://cron-job.org>:
  - URL: `https://<api>.vercel.app/api/cron/tick`, mỗi 1 phút.
  - Header: `Authorization: Bearer <CRON_SECRET>`.
- Ngoài ra nhiều API (xem đấu giá, giữ hàng, đặt đơn) tự xử lý phiên/lượt giữ đã hết hạn khi có người truy cập.

## 4. SePay

Đổi webhook trong SePay thành `https://<api>.vercel.app/api/webhooks/sepay` (giữ kiểu xác thực API Key). Không cần ngrok nữa.

## 5. Giới hạn cần biết của Vercel

- **Mỗi request tối đa ~4.5 MB.** Đăng món với nhiều ảnh chụp điện thoại (mỗi ảnh 2–5 MB) có thể vượt mức và bị lỗi 413. Nên nén ảnh phía trình duyệt trước khi tải lên.
- Request đầu tiên sau một lúc không dùng có thể chậm 1–3 giây (cold start).
- Mỗi request tối đa 30 giây (`maxDuration` trong `vercel.json`).

## Chạy máy local

Không đổi: `npm run dev` ở `server` vẫn listen cổng 3001 và tự chạy các job định kỳ (chỉ tắt khi có biến `VERCEL`).
