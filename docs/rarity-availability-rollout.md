# Rarity availability rollout (draft)
The first implementation establishes a database-backed policy, optimistic revision checking, audit history, authenticated admin write route and admin controls. Defaults: Common, Rare, Unique on; Epic, Legendary off. No existing cards or balances are changed.

**Do not merge or deploy this foundation on its own.** Public read filtering and server transaction enforcement are not yet wired. The admin panel explicitly labels this an integration preview.

Remaining gates: inventory of committed entries and open auctions/loans, atomic availability checks in acquisition/mint/reward, marketplace, auctions, loans, user/official tournaments and lineup submission; preserve settlement/refund and earned claims; startup/scheduler checks; web/Android discovery filtering and refresh on resume; historical ownership display; integration tests with real PostgreSQL; production build patch verification; Railway staging validation. Never apply a blanket enum removal or delete ownership. See issue #457.

## Integration checkpoint
The second and third commits wire main public market, prize and tournament reads; new tournament entries; marketplace purchases; auctions and pack-auction bids/buy-now; and loan creation and acceptance. Existing financial settlement and reward claim paths are intentionally not retroactively blocked. Transactional guards use a policy row share lock. Owned cards retain their records with a rarityPaused response flag. Primary competition, marketplace and vault selectors poll the policy. The November recovery fixture uses a fixed test clock only, retaining the real expiry date.

Outstanding before production: audit and test all build-generated route variants, existing funded commitments, new free-cup odds and disclosure (do not silently change published odds on already-entered cups), other reward/mint pathways and scheduler behavior, card-level UI and native navigation. Validate admin policy access and changes in staging with PostgreSQL, confirm complete CI, then deploy. Do not merge incomplete changes.
