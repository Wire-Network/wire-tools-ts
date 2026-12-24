"use strict";
const assert = require("node:assert/strict");
const {SysioContracts} = require("@wireio/sdk-core");

async function nextReturnId(ctx) {
  const {rows} = await ctx.wire.getSysioContract(SysioContracts.SysioContractName.synd)
    .tables.syndcounters.query({limit: 1});
  // A fresh depot creates this singleton when it first allocates an ID.
  if (rows.length === 0) return 1n;
  const row = rows[0].value ?? rows[0];
  assert.ok(row.next_request_id != null, "desyndication request counter");
  return BigInt(row.next_request_id);
}

module.exports = {nextReturnId};
