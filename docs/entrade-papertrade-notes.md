# Entrade Papertrade (Demo Money trên Entrade Product) — Implementation Notes

## 1. Cấu trúc kết nối thực tế (Đã tham chiếu & nâng cấp từ `D:\2026\c`)
- **Auth URL**: `POST https://services.entrade.com.vn/entrade-api/v2/auth` (`{ username, password }`)
  - Trả JWT `token` (hiệu lực 8h). Client tự động giải mã JWT payload để lấy `investorId` và `exp`, tự động re-login khi sắp hết hạn hoặc gặp `401`.
- **Papertrade Demo Base URL (Bắt buộc cách ly bằng `assertModeIsolation`)**:
  - `https://services.entrade.com.vn/papertrade-entrade-api`
  - Hệ thống **khóa cứng** không cho phép `ENTRADE_PAPER` gọi nhầm sang endpoint tiền thật `https://services.entrade.com.vn/entrade-api/derivative/orders`.
- **Các endpoint đã cài đặt trong `packages/entrade-adapter/`**:
  - Số dư & tài khoản demo: `GET /investors/:investorId/investor_account` (ưu tiên, trả `totalCash`, `orderSecure`, `derivativeDealSecure`) với fallback `GET /account_balances/:investorId`.
  - Đồng bộ gói ký quỹ phái sinh: `GET /investors/:investorId/derivative_margin_portfolios` (tự động lấy `bankMarginPortfolioId` đang active, ví dụ ID `34`, cùng `initialRate` / `maintenanceRate` / `liquidateRate`).
  - Đặt lệnh phái sinh: `POST /derivative/orders` (`side`: `NB`/`NS`, `orderType`: `LO`/`MTL`/`ATO`/`ATC`/`MAK`/`MOK`; **tự động bỏ trường `price` khi đặt `MTL`/`ATO`/`ATC`** theo đúng đặc tả Entrade Product).
  - Sổ lệnh & Chi tiết lệnh: `GET /derivative/orders`, `GET /derivative/orders/:orderId`.
  - Hủy lệnh: `DELETE /derivative/orders/:orderId`.
  - Vị thế (Deals) & Đóng Deal: `GET /derivative/deals`, `POST /derivative/deals/:dealId/_close_deal`.

## 2. Cách chạy kiểm tra ngay khi bạn điền user/pass vào `.env`
1. Copy `.env.example` thành `.env` và điền `ENTRADE_USERNAME`, `ENTRADE_PASSWORD` (không commit `.env`).
2. Kiểm tra đăng nhập, số dư demo, gói ký quỹ, lệnh & deal đang mở:
   ```bash
   npm run p99 -- entrade:status
   ```
3. Kiểm tra đặt + hủy 1 lệnh LO xa giá thị trường (an toàn, chỉ chạy khi truyền `--place-cancel-test`):
   ```bash
   npm run p99 -- entrade:smoke -- --place-cancel-test --price 1200
   ```
