---
name: MiniMax H3 only local video model
description: Operator decision that local video generation offers only MiniMax H3 workflows.
---

MiniMax H3 is the only local video model offered in the app. Wan 2.2 and LTX 2.5 workflows are no longer seeded; existing rows stay inactive (not deleted) so completed-job history keeps its workflow references.

**Why:** the user said on 2026-12-13: "We are only going to use MiniMax H3 as the main model, get rid of the other options."

**How to apply:** do not reactivate or reseed Wan/LTX workflows or add other local video families to the selector unless the user asks. The first fix only changed the development database, so the live server (create1.obtv.io, with its own database) still showed them. Startup now deactivates those exact retired seeds in every environment, but only after the new code is deployed there.
