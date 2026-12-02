# SSI FastConnect v3 — Implementation Notes & Pending Checklist

## 1. Đã hoàn thành trong `packages/ssi-adapter/`
- `config.ts`: Đọc cấu hình an toàn từ `.env` (`SSI_CLIENT_ID`, `SSI_API_KEY`, `SSI_API_SECRET`, `SSI_OTP`, `SSI_ACCOUNT_NO`, `SSI_PRIVATE_KEY`), không log secret.
- `normalizer.ts`: Chuẩn hóa `TradeMessage`, `QuoteMessage`, `IndexTickMessage`, `MarketFlagMessage` từ `@ssi.developer/ssi-sdk` (v3.3.2) sang `EventEnvelope` nội bộ theo đơn vị integer ticks (`0.1` điểm = 1 tick, `100,000 VND/điểm`), bảo toàn `UNKNOWN` aggressor khi server trả `'U'`, tách `exchangeTs` / `receivedTs` / `processTs`.
- `probe.ts` (`npm run p99 -- ssi:probe`): Probe chỉ đọc (read-only) kiểm tra Auth, `getMasterData()`, `getIndexSummary('VN30')`, `getOhlc1Minute()`, `getSecuritiesInfo()` (bao gồm kiểm tra có Open Interest hay không), và WebSocket ngắn (`subscribeSymbolTrade`, `subscribeSymbolQuote`, `subscribeIndexTrade(['VN30'])`, `subscribeMarketFlag`). Tự động redact toàn bộ token/secret trước khi xuất ma trận capabilities (`AVAILABLE` / `NOT_AVAILABLE` / `ERROR`).
- `market-source.ts`: `SsiMarketSource` cài đặt `MarketSource`, đẩy event chuẩn hóa vào `RawEventJournal` (append-only NDJSON + SHA-256).
- `trading-adapter.ts`: `SsiTradingAdapter` cài đặt `BrokerAdapter` (REST + tùy chọn `asyncTradingWs`), xử lý ACK `PD` khi chưa có `orderId`, kiểm tra runtime `isSealedApprovedOrder`, khóa sau `assertModeIsolation` (chỉ mở khi có phê duyệt `UAT`/`LIVE`).

## 2. Những điểm còn chờ xác nhận khi có tài khoản SSI thật (Chưa nghiệm thu live)
1. **Credentials & Scope thực tế**: Chưa có `SSI_CLIENT_ID`, `SSI_API_KEY`, `SSI_API_SECRET` trong `.env` để chạy `ssi:probe` trên server thật.
2. **Capabilities thực tế cần đo khi chạy probe**:
   - Tài khoản có quyền stream L1/L2 quote depth hay chỉ L1?
   - `TradeMessage.side` trên VN30F1M có trả `'B'`/`'S'` hay chỉ `'U'`?
   - `getSecuritiesInfo()` có trả `openInterest` realtime hay EOD?
   - Có được cấp môi trường UAT đặt lệnh không, hay chỉ production?
   - Quyền Trading WS / FCO conditional orders và giới hạn rate-limit thực tế.
3. **Lệnh cần chạy khi có key SSI**:
   - `npm run p99 -- ssi:probe` (xuất báo cáo ra `var/probes/ssi-probe-*.json`)
   - `npm run p99 -- ssi:capture -- --seconds 60` (ghi raw stream vào `var/journal/ssi/`)
