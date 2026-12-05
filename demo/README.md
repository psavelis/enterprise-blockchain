# Enterprise Blockchain Demo

Interactive demonstration of STARK-based settlement with recursive proof aggregation, post-quantum cryptography, and multi-rail settlement.

## Screenshots

### 1. Scenario Selection

Select from 4 enterprise scenarios and choose your settlement rail (Solana, Bitcoin, or Fiat).

![Scenario Selection](../docs/img/enterprise-blockchain-demo1.png)

### 2. Live Proof Generation

Watch real-time STARK proof aggregation with step-by-step progress and live logs.

![Live Proof Generation](../docs/img/enterprise-blockchain-demo2.png)

### 3. Settlement Results

View the final block proof, rail confirmation, and security verification status.

![Settlement Results](../docs/img/enterprise-blockchain-demo3.png)

## Quick Start (Mock Mode)

```bash
# Install dependencies
npm install

# Start development server (mock prover)
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to view the demo.

## Local Stone verification

Run `npm ci` in `demo/`, install the native verifier and select Cross-Border FX, Fiat and Local Stone verifier. The server verifies the enrolled single-debit proof before recording a simulated USD posting. Other scenarios use the explicit mock mode. [Verifier setup and fixture](../examples/stone-verification/README.md).

## Scenarios

### 1. Food Recall Settlement

Track contaminated food lots through the supply chain with cryptographic proofs of cold-chain compliance and recall execution.

- **Business Context**: Green Valley Farms spinach contamination
- **Key Features**: Cold-chain telemetry, lot tracing, distribution center flagging
- **Proof Type**: 3-tier recursive STARK aggregation

### 2. Aid Voucher Reconciliation

Reconcile international aid vouchers with verified merchant claims and compliant settlement across multiple rails.

- **Business Context**: GRANT-9001 redemption processing
- **Key Features**: Claim validation, duplicate detection, compliance checks
- **Proof Type**: 3-tier recursive STARK aggregation

### 3. Cross-Border FX Settlement

€50M EUR/JPY settlement through correspondent banks with ML-DSA-65 signatures, Hybrid KEM encryption, and 3-of-3 MPC authorization.

- **Business Context**: Leet Gaming Global Bank → Leet Gaming Settlement Corp
- **Key Features**:
  - ML-DSA-65 post-quantum signatures (NIST FIPS 204)
  - Hybrid KEM encryption (X25519 + ML-KEM-768, FIPS 203)
  - 3-of-3 MPC settlement authorization
  - ISO 20022 pain.001 message generation
- **Correspondent Chain**: MRGBDEFF → DEUTDEDB → BOTKJPJT → NOVAJPJT

### 4. MPC Sealed-Bid Auction

Enterprise procurement with secret-shared supplier bids, threshold reveal, and winner determination via additive MPC.

- **Business Context**: Industrial Steel Alloy Grade 316L procurement
- **Bidders**: Nordic Steel, Baltic Alloys, Rhine Components
- **Key Features**:
  - SHA-256 bid commitments
  - 3-of-3 additive secret sharing
  - Threshold reveal protocol
  - Winner determination with proof

## Settlement Rails

| Rail        | Protocol                    | Use Case                                |
| ----------- | --------------------------- | --------------------------------------- |
| **Solana**  | VersionedTransaction + Memo | Fast finality, proof commitment         |
| **Bitcoin** | PSBT + OP_RETURN            | Settlement anchoring, immutability      |
| **Fiat**    | ISO 20022 pain.001          | Bank integration, regulatory compliance |

## Architecture

The Next.js POST route creates a signed single-use session. Its SSE route selects the requested proof mode. In mock mode the server simulates aggregation and settlement. In Stone mode the server loads the enrolled Cairo fixture, verifies it with the locally pinned binary and calls the simulated USD rail through the same settlement service as the CLI.

## Development

### Project Structure

```
demo/
├── app/                    # Next.js App Router
│   ├── api/               # API routes (settlement, events)
│   ├── page.tsx           # Dashboard
│   ├── progress/          # Settlement progress
│   └── results/           # Settlement results
├── components/            # React components
│   ├── dashboard/         # Scenario cards, controls
│   ├── layout/            # Container, navbar
│   ├── progress/          # Step flow, logs
│   └── ui/                # Shadcn components
├── services/              # Business logic
│   ├─�� mock-settlement.ts # Mock prover flow
│   ├── real-prover-settlement.ts
│   ├── solana-adapter.ts  # Solana Devnet
│   └── bitcoin-adapter.ts # Bitcoin Testnet
├── e2e/                   # Playwright tests
├── docker-compose.yml     # Dev stack (mock)
└── docker-compose.full.yml # Full stack (real)
```

### Available Scripts

```bash
# Development
npm run dev              # Start dev server
npm run dev:full         # Dev with Docker prover
npm run build            # Production build
npm run lint             # ESLint

# Testing
npm run test             # Vitest unit tests
npm run test:run         # Vitest (CI mode)
npm run test:e2e         # Playwright E2E tests
npm run test:e2e:ui      # Playwright UI mode
npm run test:e2e:prover  # E2E with real prover

# Docker (Mock Stack)
npm run docker:up        # Start mock stack
npm run docker:down      # Stop mock stack
npm run docker:logs      # View logs

# Docker (Full Stack)
npm run docker:full:build  # Build full stack
npm run docker:full        # Start full stack
npm run docker:full:down   # Stop full stack
npm run docker:full:logs   # View logs
npm run test:e2e:full      # E2E with full stack
```

## Testing

### Unit Tests (Vitest)

```bash
npm run test:run
```

### E2E Tests (Playwright)

Full browser-based tests covering all 4 scenarios:

```bash
# Run all E2E tests
npm run test:e2e

# Run specific test file
npm run test:e2e -- e2e/scenarios.spec.ts

# Run in headed mode
npm run test:e2e:headed

# Run with Playwright UI
npm run test:e2e:ui
```

### Proof Reports

The event stream delivers a `proof:report` with the verifier verdict. Explicit mock mode reports `SIMULATED`. A verified Stone fixture produces a report like this:

```json
{
  "proofId": "0x...",
  "stateRoot": "0x...",
  "proverLatencyMs": 1234,
  "verificationResult": "VALID",
  "proverType": "stone"
}
```

## Troubleshooting

### Rate Limiting in Tests

E2E tests may hit rate limits. The limit is higher in CI/development:

```bash
CI=true npm run test:e2e
```

### Port Conflicts

```bash
# Check what's using port 3000
lsof -i :3000

# Use different port
PORT=3001 npm run dev
```

### Stone fixture verification fails

Check `STONE_VERIFIER`, `STONE_VERIFIER_SHA256`, the fixture file and the Cross-Border FX / Fiat selection against the [fixture instructions](../examples/stone-verification/README.md).

## Security

- HMAC-signed session tokens
- Rate limiting (10 req/min production, 100 req/min dev)
- CSRF protection via origin validation
- Input validation with Zod schemas
- No secrets in frontend

## Tech Stack

- **Framework**: Next.js 16 (App Router)
- **UI**: React 19, Tailwind CSS 4, Lucide Icons
- **Testing**: Vitest, React Testing Library, Playwright
- **Validation**: Zod
- **Prover**: local Stone v6 CPU AIR verifier or explicit simulation
- **Observability**: OpenTelemetry, Jaeger, Prometheus

## License

See [LICENSE](../LICENSE) in the repository root.
