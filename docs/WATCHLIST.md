# Populating the whale watchlist

`data/watchlist.json` is the input to the whale-signal pipeline: the listener watches
Transfer events **to** these addresses on Base and Ethereum, and the `whale_follow`
strategy keys off them. The seed file ships with placeholder entries only, so the
pipeline is inactive until real addresses are added. This is deliberately manual:
the quality of this list is the entire edge, and a bad address is worse than none.

## Entry format

```json
{
  "address": "0xABCD...",           // checksummed or lowercase 0x address
  "label": "short human label",
  "category": "smart_money",        // smart_money | vc | insider_cluster | deployer | other
  "chains": ["base"],               // base and/or ethereum
  "notes": "where you found it + when you verified it"
}
```

## Where to find candidates

| source | what you get | cost |
|---|---|---|
| [OKX copy-trade leaderboard](https://web3.okx.com/copy-trade/leaderboard) | ranked profitable DEX traders with realized PnL, chain filter | free |
| Nansen smart-money boards | labeled wallets, 30d realized PnL | paid |
| Arkham | entity labels, public dashboards | free/paid |
| Dune dashboards (top Base traders) | community-curated profitable traders | free |
| DexScreener top traders per hot pair | per-token top performers | free |

## Verification checklist (per address)

1. Paste into Basescan/Etherscan: it is an EOA or a known trader contract, not a
   honeypot or a dead wallet.
2. Recent activity within the last 30 days (an inactive whale produces no signals).
3. Actually trades DEX tokens on the chains you list in `chains` — a CEX-only wallet
   is useless here.
4. Record source + date in `notes`; stale entries rot fast because smart-money
   edge decays once a wallet is publicly followed.

## Operational notes

- Entries with invalid or missing addresses are skipped at load; when zero valid
  addresses remain the daemon logs an explicit warning instead of running silently.
- Restart the daemon after editing — the list is loaded once at startup.
- Start small: 5-10 high-quality wallets beat 100 noisy ones. Each watched address
  adds one `eth_getLogs` scan dimension per chain per poll on public RPCs.
- The pipeline only fires when the wallet *paid* for the transfer (quote token or
  native out in the same tx), so airdrop/dust receipts do not produce false signals.
