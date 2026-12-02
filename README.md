# Project 99 — AI Autonomous F1 (VN30F1M/F2M)

Đặc tả kỹ thuật V1.0–V1.2 (99 trang) + nâng cấp từ hệ thống `D:\2026\c`:
- **Domain & Calendar (`packages/domain/`)**: Tick nguyên (`0.1` điểm = 1 tick, `100,000 VND/điểm`), lịch phiên HNX, bộ giải mã hợp đồng thực F1/F2 (`resolveActiveContracts`, `resolveLiveContracts` hỗ trợ mã KRX), schema `DecisionIntent` & `MacroEvent` (Zod strict), cách ly chế độ & che bí mật (`redactSecrets`).
- **Storage (`packages/storage/`)**: Raw NDJSON journal bất biến + SHA-256 checksum manifest, durable OMS outbox & fill ledger.
- **SSI FastConnect v3 (`packages/ssi-adapter/`)**: Auth, Normalizer, Read-only Capability Probe (`ssi:probe`), Live MarketSource (`ssi:capture`), Trading Adapter (`UAT`/`LIVE` locked). Xem [docs/ssi-api-notes.md](docs/ssi-api-notes.md).
- **Entrade Papertrade Demo (`packages/entrade-adapter/`)**: Kết nối tiền demo trên Entrade Product (`papertrade-entrade-api`), khóa an toàn chống gửi nhầm tiền thật. Xem [docs/entrade-papertrade-notes.md](docs/entrade-papertrade-notes.md).
- **Features, Zones, Detectors, Replay, Sim, Risk, OMS**:
  - `packages/features/`: BarAggregator (không gộp qua nghỉ trưa), SMA/EMA/MACD/Wilder RSI/ATR/BB Squeeze/Efficiency Ratio, L1 Microprice/QI/OFI (A13), 1m Micro-tape (A12), Causal F1–VN30 join (A02).
  - `packages/zones/`: Causal Swing Engine (A03), Two-way Fibo Retracement & Extension (A04/A05), Bounded Zone Fusion & State Machine (A06/A07).
  - `packages/detectors/`: Double Sweep (A16), Absorption (A14), Online CUSUM Regime (A17), Effort vs Result, Causal MacroEvent Store (B10/B11).
  - `packages/sim/`: Dynamic Walk-Book Slippage (B07), Queue-Aware Limit Simulator (B08), `PaperBrokerAdapter`.
  - `packages/risk/` & `packages/oms/`: Fractional Kelly (B01), Multi-Outcome Log-Growth Sizing (B02), `ProfitLockGuard`, `DayLossGuard`, `RiskGuardian` (B03), `CircuitBreaker` (B04), `OrderManagementSystem` (B05).

## Lệnh chạy nhanh
```bash
npm run build
npm test
npm run replay
npm run p99 -- entrade:status
npm run p99 -- ssi:probe
```
