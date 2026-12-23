# Node-owner NFT flow

A node-owner registration creates a fresh Wire account. Existing names
reject with `ACCOUNT_EXISTS` (7). The direct rejection fixtures verify the audit,
membership and Ethereum links. The BAR commit phase verifies delivery through OPP: the
bootstrap turns on tracked commitments, so the depot registers each claim through
`regnodev2` and returns its result to BAR. Epochs are depot-paced and
nothing is queued to Ethereum before a claim, so the claim itself drives Ethereum: the outpost emits
it with its reply to the depot's next envelope, and the relays' report of the outpost's
backlog to the depot (`sysio.msgch::reportqueue`) makes Ethereum due for that envelope.
The commit-path wait adds no traffic.
