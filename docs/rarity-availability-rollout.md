# Rarity availability rollout (draft)
The first implementation establishes a database-backed policy, optimistic revision checking, audit history, authenticated admin write route and admin controls. Defaults: Common, Rare, Unique on; Epic, Legendary off. No existing cards or balances are changed.

**Do not merge or deploy this foundation on its own.** Public read filtering and server transaction enforcement are not yet wired. The admin panel explicitly labels this an integration preview.

Remaining gates: inventory of committed entries and open auctions/loans, atomic availability checks in acquisition/mint/reward, marketplace, auctions, loans, user/official tournaments and lineup submission; preserve settlement/refund and earned claims; startup/scheduler checks; web/Android discovery filtering and refresh on resume; historical ownership display; integration tests with real PostgreSQL; production build patch verification; Railway staging validation. Never apply a blanket enum removal or delete ownership. See issue #457.
